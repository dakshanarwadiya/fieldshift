from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from uuid import uuid4


class IntakeCases:
    def intake_form(self):
        return {
            "request_id": str(uuid4()), "title": "  Inspect loading bay switch  ",
            "site": "North workshop", "area": "Hingna, Nagpur", "asset": "Switch B-12",
            "priority": "high", "assignee": "Leena Patil", "description": "Confirm the alignment.",
        }

    def test_concurrent_intake_receipts_and_replay_after_reassignment(self):
        payload = self.intake_form()
        barrier = Barrier(4)
        def send(_):
            barrier.wait(timeout=10)
            return self.client.post("/api/orders", json=payload)
        with ThreadPoolExecutor(max_workers=4) as pool:
            replies = list(pool.map(send, range(4)))
        self.assertCountEqual([r.status_code for r in replies], [201, 200, 200, 200])
        order = replies[0].json()
        self.assertTrue(all(r.json() == order for r in replies))
        self.assertEqual((order["title"], order["version"]), (payload["title"].strip(), 1))
        self.assertEqual(len(self.client.get("/api/orders").json()["orders"]), 7)
        reassigned = self.client.post(f"/api/orders/{order['id']}/assign", json={"assignee": "Arjun Kale", "base_version": 1})
        reassigned.raise_for_status()
        replay = self.client.post("/api/orders", json=payload)
        self.assertEqual(replay.status_code, 200)
        self.assertEqual(replay.json(), reassigned.json())
        self.assertEqual(self.client.post("/api/orders", json=payload | {"title": "Changed input"}).status_code, 409)
        other = self.client.post("/api/orders", json=payload | {"request_id": str(uuid4())})
        self.assertEqual(other.status_code, 201)
        self.assertNotEqual(other.json()["id"], order["id"])

    def test_invalid_intake_creates_no_order(self):
        payload = self.intake_form()
        for invalid in ({"title":" "}, {"area":"x"*101}, {"priority":"critical"},
                        {"assignee":"Unknown"}, {"description":"x"*501}, {"site":"A\x00B"}):
            with self.subTest(field=list(invalid)):
                self.assertEqual(self.client.post("/api/orders", json=payload | invalid).status_code, 422)
        self.assertEqual(len(self.client.get("/api/orders").json()["orders"]), 6)
