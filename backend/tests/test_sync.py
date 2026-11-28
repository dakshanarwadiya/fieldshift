import json
import os
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Barrier
from uuid import UUID, uuid4

from fastapi.testclient import TestClient
from sqlalchemy import create_engine, text
from sqlalchemy.engine import make_url

from backend.app import create_app
from backend import intake, store
from backend.tests.intake_cases import IntakeCases


class SyncCases(IntakeCases):
    def setUp(self):
        self.client = self.enterContext(TestClient(create_app(self.database), base_url="http://127.0.0.1"))
        self.url = "/api/orders/WO-1042"
        self.order = self.client.get("/api/orders").json()["orders"][0]
        self.submission = {
            "operation_id": str(uuid4()), "base_version": self.order["version"],
            "author": "Mira Shah", "note": "Sensor recalibrated. Alignment confirmed.",
        }

    def test_seed_and_restart_persistence(self):
        initial = self.client.get("/api/orders").json()
        self.assertEqual(self.order["id"], "WO-1042")
        self.assertEqual(self.order["title"], "Inspect dock sensor")
        self.assertEqual(len(initial["orders"]), 6)
        self.assertGreaterEqual(sum(o["assignee"] == "Mira Shah" for o in initial["orders"]), 3)
        self.assertIn("Arjun Kale", initial["technicians"])
        self.assertEqual(self.client.get("/api/health").json(), {"status": "ok"})
        response = self.client.post(self.url + "/completion", json=self.submission)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["outcome"], "applied")
        with TestClient(create_app(self.database), base_url="http://127.0.0.1") as after_restart:
            retry = after_restart.post(self.url + "/completion", json=self.submission)
            self.assertEqual(retry.json(), response.json())
            order = after_restart.get("/api/orders").json()["orders"][0]
            self.assertEqual(order["status"], "completed")
            self.assertEqual(order["version"], 2)
            self.assertEqual(len(order["notes"]), 1)
            self.assertEqual(order["notes"][0]["text"], self.submission["note"])

    def test_stale_completion_preserves_new_assignment_and_note(self):
        reassigned = self.client.post(self.url + "/assign", json={"assignee": "Arjun Kale", "base_version": 1})
        self.assertEqual(reassigned.status_code, 200)
        self.assertEqual(reassigned.json()["version"], 2)
        conflict = self.client.post(self.url + "/completion", json=self.submission).json()
        self.assertEqual(conflict["outcome"], "conflict")
        order = conflict["order"]
        self.assertEqual((order["assignee"], order["status"], order["version"]), ("Arjun Kale", "assigned", 3))
        self.assertEqual(order["notes"][0]["state"], "conflict")
        self.assertEqual(order["notes"][0]["author"], "Mira Shah")
        self.assertEqual(order["notes"][0]["text"], self.submission["note"])
        self.assertEqual(self.client.post(self.url + "/completion", json=self.submission).json(), conflict)
        resolution = {"base_version": 2, "decision": "keep", "operation_id": self.submission["operation_id"]}
        self.assertEqual(self.client.post(self.url + "/resolve", json=resolution).status_code, 409)
        resolution["base_version"] = 3
        resolved = self.client.post(self.url + "/resolve", json=resolution).json()
        self.assertEqual(resolved["notes"][0]["state"], "kept")
        self.assertEqual((resolved["status"], resolved["assignee"]), ("assigned", "Arjun Kale"))
        replay = self.client.post(self.url + "/completion", json=self.submission).json()
        self.assertEqual(replay, {"order": resolved, "outcome": "conflict"})

    def test_accept_and_order_version_protects_dispatch_actions(self):
        self.client.post(self.url + "/assign", json={"assignee": "Arjun Kale", "base_version": 1}).raise_for_status()
        stale = self.client.post(self.url + "/assign", json={"assignee": "Mira Shah", "base_version": 1})
        self.assertEqual(stale.status_code, 409)
        order = self.client.post(self.url + "/completion", json=self.submission).json()["order"]
        decision = {"operation_id": self.submission["operation_id"], "decision": "accept", "base_version": order["version"]}
        accepted = self.client.post(self.url + "/resolve", json=decision).json()
        self.assertEqual((accepted["status"], accepted["assignee"]), ("completed", "Arjun Kale"))
        self.assertEqual((accepted["notes"][0]["state"], accepted["notes"][0]["author"]), ("accepted", "Mira Shah"))
        self.assertEqual(self.client.post(self.url + "/resolve", json=decision).status_code, 409)
        self.assertEqual(self.client.post(self.url + "/assign", json={"base_version": accepted["version"], "assignee": "Mira Shah"}).status_code, 409)

    def test_duplicate_concurrent_deliveries_have_one_effect(self):
        barrier = Barrier(4)
        def send(_):
            barrier.wait(timeout=10)
            response = self.client.post(self.url + "/completion", json=self.submission)
            response.raise_for_status()
            return response.json()
        with ThreadPoolExecutor(max_workers=4) as pool:
            replies = list(pool.map(send, range(4)))
        self.assertTrue(all(reply == replies[0] for reply in replies))
        self.assertEqual(replies[0]["order"]["version"], 2)
        self.assertEqual(len(replies[0]["order"]["notes"]), 1)

    def test_two_distinct_offline_submissions_keep_both_notes(self):
        barrier = Barrier(2)
        def send(index):
            payload = self.submission | {"operation_id": str(uuid4()), "note": f"Reading {index}"}
            barrier.wait(timeout=10)
            response = self.client.post(self.url + "/completion", json=payload)
            response.raise_for_status()
            return response.json()["outcome"]
        with ThreadPoolExecutor(max_workers=2) as pool:
            self.assertCountEqual(pool.map(send, range(2)), ["applied", "conflict"])
        order = self.client.get("/api/orders").json()["orders"][0]
        self.assertEqual((order["status"], order["version"]), ("completed", 3))
        self.assertCountEqual([note["text"] for note in order["notes"]], ["Reading 0", "Reading 1"])

    def test_reassignment_racing_with_completion_preserves_the_winning_change(self):
        barrier = Barrier(2)
        def send(action):
            payload = self.submission if action == "completion" else {"base_version": 1, "assignee": "Arjun Kale"}
            barrier.wait(timeout=10)
            return self.client.post(self.url + "/" + action, json=payload)
        with ThreadPoolExecutor(max_workers=2) as pool:
            assignment, completion = pool.map(send, ("assign", "completion"))
        completion.raise_for_status()
        outcome = completion.json()["outcome"]
        order = self.client.get("/api/orders").json()["orders"][0]
        expected = (409, "Mira Shah", "completed", 2) if outcome == "applied" else (200, "Arjun Kale", "assigned", 3)
        self.assertEqual((assignment.status_code, order["assignee"], order["status"], order["version"]), expected)
        self.assertEqual(len(order["notes"]), 1)
        self.assertEqual(order["notes"][0]["state"], outcome)

    def test_reused_key_rejected_for_different_text_or_order(self):
        self.client.post(self.url + "/completion", json=self.submission).raise_for_status()
        for path, change in ((self.url, {"note": "Altered"}), (self.url, {"author": "Arjun Kale"}),
                             (self.url, {"base_version": 2}), ("/api/orders/WO-1043", {})):
            with self.subTest(path=path, change=change):
                response = self.client.post(path + "/completion", json=self.submission | change)
                self.assertEqual(response.status_code, 409)
        self.assertEqual(self.client.get("/api/orders").json()["orders"][1]["notes"], [])

    def test_invalid_submissions_do_not_create_notes(self):
        for change in ({"note": " "}, {"note": "a\x00b"}, {"author": "Unknown"}, {"base_version": 0}, {"operation_id": "not-a-uuid"}, {"note": "x" * 2001}):
            with self.subTest(change=list(change)):
                response = self.client.post(self.url + "/completion", json=self.submission | change)
                self.assertEqual(response.status_code, 422)
        self.assertEqual(self.client.post("/api/orders/WO-9999/completion", json=self.submission).status_code, 404)
        self.assertEqual(self.client.get("/api/orders").json()["orders"][0]["notes"], [])
        self.assertIn("no-store", self.client.get("/api/orders").headers["cache-control"])

    def test_pre_identity_office_upgrade_preserves_existing_work(self):
        previous = self.client.post(self.url + "/completion", json=self.submission).json()["order"]
        # The first release had only orders and notes. Recreate that exact
        # schema in this test's disposable file / uniquely named test schema.
        with self.client.app.state.engine.begin() as conn:
            store.office.drop(conn)
            intake.intakes.drop(conn)
        with TestClient(create_app(self.database), base_url="http://localhost") as upgraded:
            board = upgraded.get("/api/orders").json()
            self.assertEqual(board["orders"][0], previous)
            office_id = str(UUID(board["office_id"]))
            retry = upgraded.post(self.url + "/completion", json=self.submission, headers={"X-Fieldshift-Office": office_id})
            self.assertEqual(retry.json(), {"outcome": "applied", "order": previous})
            self.assertEqual(upgraded.post("/api/orders", json=self.intake_form()).status_code, 201)
        with TestClient(create_app(self.database), base_url="http://localhost") as restarted:
            after = restarted.get("/api/orders").json()
            self.assertEqual(after["office_id"], office_id)
            self.assertEqual(after["orders"][0], previous)
            self.assertEqual(len(after["orders"]), 7)

    def test_unicode_limit_and_malformed_input(self):
        path = self.url + "/completion"
        headers = {"Content-Type": "application/json"}
        for body in (b"{", b"null", b"[]"):
            with self.subTest(body=body):
                self.assertEqual(self.client.post(path, headers=headers, content=body).status_code, 422)
        invalid_note = self.submission | {"note": self.submission["note"] + "\0"}
        invalid = self.client.post(path, json=invalid_note)
        self.assertEqual(invalid.status_code, 422)
        self.assertEqual(invalid.json()["detail"][0]["loc"], ["body", "note"])
        self.assertNotIn(self.submission["note"], invalid.text)
        self.assertEqual(self.client.get("/api/unknown").status_code, 404)
        self.assertEqual(self.client.delete("/api/orders").status_code, 405)
        note = "🔧" * 2000
        data = json.dumps(self.submission | {"note": note}, ensure_ascii=True).encode()
        reply = self.client.post(path, headers=headers, content=data)
        self.assertEqual(reply.status_code, 200)
        self.assertEqual([entry["text"] for entry in reply.json()["order"]["notes"]], [note])

    def test_office_identity_survives_restart_and_guards_each_write(self):
        office_id = self.client.get("/api/orders").json()["office_id"]
        self.assertEqual(str(UUID(office_id)), office_id)
        with TestClient(create_app(self.database), base_url="http://localhost") as restarted:
            self.assertEqual(restarted.get("/api/orders").json()["office_id"], office_id)
        wrong = {"X-Fieldshift-Office": str(uuid4())}
        self.assertEqual(self.client.post("/api/orders", json=self.intake_form(), headers=wrong).status_code, 412)
        for action, data in (("completion", self.submission), ("assign", {"assignee": "Arjun Kale", "base_version": 1}),
                             ("resolve", {"operation_id": self.submission["operation_id"], "decision": "keep", "base_version": 1})):
            with self.subTest(action=action):
                self.assertEqual(self.client.post(f"{self.url}/{action}", headers=wrong, json=data).status_code, 412)
        self.assertEqual(self.client.get("/api/orders").json()["orders"][0], self.order)
        browser_headers = {"Origin": "http://127.0.0.1", "Sec-Fetch-Site": "same-origin"}
        self.assertEqual(self.client.post(self.url + "/completion", headers=browser_headers, json=self.submission).status_code, 428)
        self.assertEqual(self.client.get("/api/orders").json()["orders"][0], self.order)
        right = {"X-Fieldshift-Office": office_id, **browser_headers}
        self.client.post(self.url + "/completion", headers=right, json=self.submission).raise_for_status()

    def test_concurrent_conflict_decisions_only_change_their_own_note(self):
        self.client.post(self.url + "/assign", json={"assignee": "Arjun Kale", "base_version": 1}).raise_for_status()
        ids = [str(uuid4()), str(uuid4())]
        for key in ids:
            self.client.post(self.url + "/completion", json=self.submission | {"operation_id": key}).raise_for_status()
        barrier = Barrier(2)
        def decide(pair):
            key, decision = pair
            barrier.wait(timeout=10)
            return self.client.post(self.url + "/resolve", json={"operation_id": key, "decision": decision, "base_version": 4})
        with ThreadPoolExecutor(max_workers=2) as pool:
            replies = list(pool.map(decide, zip(ids, ("keep", "accept"))))
        self.assertCountEqual([r.status_code for r in replies], [200, 409])
        remaining = next(i for i, result in enumerate(replies) if result.status_code == 409)
        last = self.client.post(self.url + "/resolve", json={"operation_id": ids[remaining],
                                "decision": ("keep", "accept")[remaining], "base_version": 5}).json()
        self.assertEqual((last["status"], last["assignee"], last["version"]), ("completed", "Arjun Kale", 6))
        self.assertEqual({n["operation_id"]: n["state"] for n in last["notes"]}, dict(zip(ids, ("kept", "accepted"))))

    def test_opposite_decisions_on_one_note_cannot_overwrite_the_first_decision(self):
        self.client.post(self.url + "/assign", json={"assignee": "Arjun Kale", "base_version": 1}).raise_for_status()
        conflict = self.client.post(self.url + "/completion", json=self.submission).json()["order"]
        base = {"operation_id": self.submission["operation_id"], "base_version": conflict["version"]}
        barrier = Barrier(2)
        def decide(decision):
            barrier.wait(timeout=10)
            return self.client.post(self.url + "/resolve", json=base | {"decision": decision})
        with ThreadPoolExecutor(max_workers=2) as pool:
            kept, accepted = pool.map(decide, ("keep", "accept"))
        self.assertCountEqual([kept.status_code, accepted.status_code], [200, 409])
        order = self.client.get("/api/orders").json()["orders"][0]
        final = ("assigned", "kept") if kept.is_success else ("completed", "accepted")
        self.assertEqual((order["status"], order["notes"][0]["state"]), final)
        self.assertEqual(order["version"], conflict["version"] + 1)
        self.assertEqual(len(order["notes"]), 1)


class SQLiteSyncTests(SyncCases, unittest.TestCase):
    def setUp(self):
        directory = self.enterContext(tempfile.TemporaryDirectory())
        self.database = f"sqlite:///{Path(directory) / 'test.sqlite3'}"
        super().setUp()

    def test_local_browser_request_policy(self):
        self.assertEqual(self.client.get("/api/health", headers={"Host": "office.example.invalid"}).status_code, 400)
        for headers in ({"Origin": "http://localhost:4444"}, {"Origin": "null"}, {"Sec-Fetch-Site": "cross-site"}):
            with self.subTest(headers=headers):
                self.assertEqual(self.client.post(self.url + "/completion", headers=headers, json=self.submission).status_code, 403)
        self.assertEqual(self.client.post(self.url + "/completion", content=b"{}", headers={"Content-Type": "text/plain"}).status_code, 415)
        oversized = b" " * 32768 + b"{}"
        for body in (oversized, iter([oversized[:20000], oversized[20000:]])):
            with self.subTest(streaming=not isinstance(body, bytes)):
                response = self.client.post(self.url + "/completion", headers={"Content-Type": "application/json"}, content=body)
                self.assertEqual(response.status_code, 413)
        self.assertEqual(self.client.get("/api/orders").json()["orders"][0], self.order)

    def test_two_independent_databases_have_different_identities(self):
        other_path = Path(self.enterContext(tempfile.TemporaryDirectory())) / "office.sqlite3"
        with TestClient(create_app(f"sqlite:///{other_path}"), base_url="http://localhost") as other:
            self.assertNotEqual(self.client.get("/api/orders").json()["office_id"], other.get("/api/orders").json()["office_id"])


@unittest.skipUnless(os.getenv("FIELDSHIFT_TEST_POSTGRES_URL"), "Set FIELDSHIFT_TEST_POSTGRES_URL to a disposable PostgreSQL database")
class PostgreSQLSyncTests(SyncCases, unittest.TestCase):
    def setUp(self):
        url = make_url(os.environ["FIELDSHIFT_TEST_POSTGRES_URL"]).set(drivername="postgresql+psycopg")
        schema = "fieldshift_test_" + uuid4().hex
        admin = create_engine(url)
        self.addCleanup(admin.dispose)
        with admin.begin() as conn:
            conn.execute(text(f'CREATE SCHEMA "{schema}"'))
        def remove_schema():
            with admin.begin() as conn:
                conn.execute(text(f'DROP SCHEMA "{schema}" CASCADE'))
        self.addCleanup(remove_schema)
        self.database = url.update_query_dict({"options": f"-csearch_path={schema}"}).render_as_string(hide_password=False)
        super().setUp()
