import os
import unittest
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from unittest.mock import patch
from uuid import uuid4

from fastapi.testclient import TestClient
from sqlalchemy import MetaData, create_engine, func, inspect, select
from sqlalchemy.engine import make_url
from sqlalchemy.schema import DropSchema

from backend import public_demo
from backend.app import create_app

HOST = "fieldshift.example.test"


class PublicConfigTests(unittest.TestCase):
    def test_hosting_requires_postgres_stable_secret_and_explicit_hosts(self):
        with patch.dict(os.environ, {"VERCEL": "1"}, clear=True):
            for url in (None, "sqlite:///local.sqlite"):
                with self.assertRaisesRegex(ValueError, "PostgreSQL"):
                    create_app(url)
            url = "postgresql://localhost/unused"
            with self.assertRaisesRegex(ValueError, "SECRET"):
                create_app(url)
            with patch.dict(os.environ, {"FIELDSHIFT_SESSION_SECRET": "x" * 32, "FIELDSHIFT_PUBLIC_HOST": "*.example.test"}):
                with self.assertRaisesRegex(ValueError, "hostname"):
                    create_app(url)


@unittest.skipUnless(os.getenv("FIELDSHIFT_TEST_POSTGRES_URL"), "Requires a disposable PostgreSQL database")
class PublicOfficeTests(unittest.TestCase):
    def setUp(self):
        self.db = os.environ["FIELDSHIFT_TEST_POSTGRES_URL"]
        self.enterContext(patch.dict(os.environ, {"FIELDSHIFT_PUBLIC_DEMO": "1", "FIELDSHIFT_PUBLIC_HOST": HOST,
                                                   "FIELDSHIFT_SESSION_SECRET": uuid4().hex}))
        # Keep cleanup within this test's unique registry, even on a shared test server.
        directory = MetaData(schema="fieldshift_test_" + uuid4().hex)
        self.records = public_demo.offices.to_metadata(directory, schema=directory.schema)
        self.enterContext(patch.object(public_demo, "registry", directory))
        self.enterContext(patch.object(public_demo, "offices", self.records))
        self.admin = create_engine(make_url(self.db).set(drivername="postgresql+psycopg"))
        self.addCleanup(self.admin.dispose)
        def cleanup():
            with self.admin.begin() as conn:
                if inspect(conn).has_table(self.records.name, schema=directory.schema):
                    for identity in conn.scalars(select(self.records.c.id)):
                        conn.execute(DropSchema(public_demo.schema_name(identity), if_exists=True, cascade=True))
                conn.execute(DropSchema(directory.schema, if_exists=True, cascade=True))
        self.addCleanup(cleanup)
        self.a = self.client()
        self.b = self.client()
        self.payload = {"author": "Mira Shah", "base_version": 1, "operation_id": str(uuid4()), "note": "Workshop A checked."}
        self.path = "/api/orders/WO-1042/completion"

    def client(self):
        return self.enterContext(TestClient(create_app(self.db), base_url=f"https://{HOST}"))

    def count(self):
        with self.admin.connect() as conn:
            return conn.scalar(select(func.count()).select_from(self.records))

    def post(self, client, identity, data=None, path=None):
        return client.post(path or self.path, json=data or self.payload,
                           headers={"X-Fieldshift-Office": identity, "Origin": f"https://{HOST}"})

    def test_secure_session_read_is_cheap_and_writes_require_the_correct_office(self):
        a = self.a.get("/api/orders")
        identity = a.json()["office_id"]
        for flag in ("HttpOnly", "Secure", "SameSite=strict", "Path=/"):
            self.assertIn(flag, a.headers["set-cookie"])
        self.assertNotIn("Domain=", a.headers["set-cookie"])
        self.assertIn("no-store", a.headers["cache-control"])
        self.assertEqual(self.a.get("/api/orders").json(), a.json())
        self.assertEqual(self.post(self.b, identity).status_code, 428)
        b = self.b.get("/api/orders").json()
        self.assertNotEqual(b["office_id"], identity)
        self.assertEqual(b["orders"], a.json()["orders"])
        self.assertEqual(self.post(self.b, identity).status_code, 412)
        self.assertEqual(self.a.post(self.path, json=self.payload).status_code, 428)
        self.assertEqual(self.a.get("/api/orders", headers={"Host": "other.example.test"}).status_code, 400)
        self.assertEqual(self.count(), 0)

    def test_concurrent_first_writes_are_private_and_receipts_survive_a_cold_start(self):
        identity = self.a.get("/api/orders").json()["office_id"]
        barrier = Barrier(4)
        def submit(_):
            barrier.wait(timeout=10)
            return self.post(self.a, identity)
        with ThreadPoolExecutor(max_workers=4) as pool:
            replies = list(pool.map(submit, range(4)))
        for r in replies:
            self.assertEqual(r.status_code, 200, r.text)
            self.assertEqual(r.json(), replies[0].json())
        order = replies[0].json()["order"]
        self.assertEqual((order["version"], len(order["notes"])), (2, 1))
        b = self.b.get("/api/orders").json()
        self.assertEqual((b["orders"][0]["status"], b["orders"][0]["notes"]), ("assigned", []))
        separate = self.post(self.b, b["office_id"], self.payload | {"note": "Visitor B note."})
        self.assertEqual(separate.status_code, 200)
        self.assertEqual(self.count(), 2)

        # Deliberately omit lifespan events, as some serverless adapters do.
        app = create_app(self.db)
        restarted = TestClient(app, base_url=f"https://{HOST}", cookies=self.a.cookies)
        try:
            recovered = restarted.get("/api/orders").json()
            self.assertEqual((recovered["office_id"], recovered["orders"][0]), (identity, order))
            self.assertEqual(self.post(restarted, identity).json(), replies[0].json())
        finally:
            restarted.close()
            app.state.engine.dispose()

    def test_limits_allow_replay_and_expired_space_is_reclaimed(self):
        a = self.a.get("/api/orders").json()["office_id"]
        self.enterContext(patch.object(public_demo, "MAX_NOTES", 1))
        self.enterContext(patch.object(public_demo, "MAX_OFFICES", 1))
        saved = self.post(self.a, a)
        self.assertEqual(saved.status_code, 200, saved.text)
        self.assertEqual(self.post(self.a, a).json(), saved.json())
        extra = self.post(self.a, a, self.payload | {"operation_id": str(uuid4())})
        self.assertEqual(extra.status_code, 409)
        self.assertEqual(self.a.get("/api/orders").json()["orders"][0], saved.json()["order"])
        b = self.b.get("/api/orders").json()["office_id"]
        self.assertEqual(self.post(self.b, b).status_code, 503)
        self.assertEqual(self.count(), 1)
        later = public_demo.time.time() + public_demo.LIFETIME + 10
        with patch.object(public_demo, "time") as clock:
            clock.time.return_value = later
            self.assertEqual(self.post(self.a, a).status_code, 428)
            fresh = self.a.get("/api/orders").json()["office_id"]
            self.assertNotEqual(a, fresh)
            self.assertEqual(self.post(self.a, fresh).status_code, 200)
        self.assertEqual(self.count(), 1)
        with self.admin.connect() as conn:
            self.assertFalse(inspect(conn).has_schema(public_demo.schema_name(a)))

    def test_intakes_and_replays_are_scoped_to_the_visitor_even_at_capacity(self):
        self.enterContext(patch.object(public_demo, "MAX_ORDERS", 7))
        a = self.a.get("/api/orders").json()["office_id"]
        b = self.b.get("/api/orders").json()["office_id"]
        form = {"request_id": str(uuid4()), "title": "Test gearbox A", "site": "Workshop A", "area": "Pune",
                "asset": "Gearbox A", "description": "Check alignment.", "priority": "high", "assignee": "Arjun Kale"}
        created = self.post(self.a, a, form, "/api/orders")
        self.assertEqual(created.status_code, 201, created.text)
        self.assertEqual(len(self.b.get("/api/orders").json()["orders"]), 6)
        replay = self.post(self.a, a, form, "/api/orders")
        self.assertEqual((replay.status_code, replay.json()), (200, created.json()))
        full = self.post(self.a, a, form | {"request_id": str(uuid4())}, "/api/orders")
        self.assertEqual(full.status_code, 409)
        self.assertEqual(len(self.a.get("/api/orders").json()["orders"]), 7)
        other = self.post(self.b, b, form | {"title": "Visitor B task"}, "/api/orders")
        self.assertEqual(other.status_code, 201, other.text)
        self.assertEqual(other.json()["id"], created.json()["id"])
        self.assertEqual(self.a.get("/api/orders").json()["orders"][-1]["title"], form["title"])
