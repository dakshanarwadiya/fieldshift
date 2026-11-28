"""Run the SQLite and PostgreSQL suites, optionally exercising a 1,000-order synthetic office."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import os
from pathlib import Path
import socket
from statistics import median
import sys
from tempfile import TemporaryDirectory
from time import perf_counter
import unittest
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
from fastapi.testclient import TestClient
from backend import store
from backend.app import create_app
import run_local


def check_load(url):
    app = create_app(url)
    with TestClient(app, base_url="http://localhost") as client:
        template = client.get("/api/orders").json()["orders"][0]
        orders = [{key: value for key, value in (template | {"id": f"LOAD-{i:04d}"}).items()
                   if key in store.orders.c} for i in range(994)]
        with app.state.engine.begin() as conn:
            conn.execute(store.orders.insert(), orders)
        submissions = {f"LOAD-{i:04d}": {"operation_id": str(uuid4()), "base_version": 1,
                       "author": template["assignee"], "note": f"Fixture inspection {i}."} for i in range(24)}

        def deliver(order_id):
            receipt = client.post(f"/api/orders/{order_id}/completion", json=submissions[order_id])
            receipt.raise_for_status()
            assert receipt.json()["outcome"] == "applied"

        with ThreadPoolExecutor(max_workers=8) as pool:
            list(pool.map(deliver, list(submissions) * 2))

        def read(_):
            start = perf_counter()
            response = client.get("/api/orders")
            elapsed = (perf_counter() - start) * 1000
            response.raise_for_status()
            records = response.json()["orders"]
            assert len(records) == 1000
            selected = [r for r in records if r["id"] in submissions]
            assert len(selected) == 24
            for record in selected:
                original = submissions[record["id"]]
                assert (record["status"], record["version"], len(record["notes"])) == ("completed", 2, 1)
                assert record["notes"][0]["operation_id"] == original["operation_id"]
                assert record["notes"][0]["text"] == original["note"]
            return elapsed

        with ThreadPoolExecutor(max_workers=4) as pool:
            timings = sorted(pool.map(read, range(20)))
        print("PASS 48 deliveries at eight workers produced 24 unique completions.")
        print(f"PASS 20 full reads of 1,000 orders at four workers. Median {median(timings):.0f} ms, "
              f"p95 {timings[18]:.0f} ms, max {max(timings):.0f} ms (in-process HTTP, local PostgreSQL).")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--load", action="store_true", help="Also exercise concurrent deliveries and reads.")
    args = parser.parse_args()
    # This process owns its database. Neither DATABASE_URL nor the demo office is used.
    with TemporaryDirectory(prefix="fieldshift-verify-") as temp:
        run_local.LOCAL = Path(temp)
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            run_local.PG_PORT = sock.getsockname()[1]
        with run_local.local_database(False, False) as (url, backend):
            if backend != "local PostgreSQL":
                raise SystemExit("Add PostgreSQL's bin directory to PATH before running these checks.")
            os.environ["FIELDSHIFT_TEST_POSTGRES_URL"] = url
            suite = unittest.defaultTestLoader.discover(str(ROOT / "backend/tests"))
            result = unittest.TextTestRunner(verbosity=2).run(suite)
            if not result.wasSuccessful() or result.skipped or not result.testsRun:
                raise SystemExit(1)
            if args.load:
                check_load(url)


if __name__ == "__main__":
    main()
