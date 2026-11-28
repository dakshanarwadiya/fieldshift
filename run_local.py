"""Start the local Fieldshift office on loopback, using the installed PostgreSQL tools when available."""
import argparse
import asyncio
import os
from pathlib import Path
import secrets
import shutil
import socket
import subprocess
import sys
from contextlib import contextmanager

import uvicorn

ROOT = Path(__file__).resolve().parent
LOCAL = ROOT / ".local"
PG_PORT = 55438


@contextmanager
def local_database(use_sqlite, configured_db):
    if configured_db:
        if not (configured := os.environ.get("DATABASE_URL")):
            raise RuntimeError("--configured-db requires DATABASE_URL to be set for this process.")
        yield configured, "configured database"
        return

    sqlite_file = LOCAL / "fieldshift.sqlite3"
    data = LOCAL / "pgdata"
    if use_sqlite or (sqlite_file.is_file() and not data.exists()):
        LOCAL.mkdir(mode=0o700, exist_ok=True)
        yield f"sqlite:///{sqlite_file.as_posix()}", "SQLite"
        return

    pg_ctl = shutil.which("pg_ctl")
    if not pg_ctl:
        if data.exists():
            raise RuntimeError("Add PostgreSQL bin to PATH to reopen the existing Fieldshift office.")
        LOCAL.mkdir(mode=0o700, exist_ok=True)
        yield f"sqlite:///{sqlite_file.as_posix()}", "SQLite"
        return

    LOCAL.mkdir(mode=0o700, exist_ok=True)
    password_file = LOCAL / "pg-password"
    if not (data / "PG_VERSION").is_file():
        if not password_file.exists():
            with password_file.open("x", encoding="ascii") as handle:
                handle.write(secrets.token_hex(32))
            password_file.chmod(0o600)
        initdb = Path(pg_ctl).with_name("initdb" + Path(pg_ctl).suffix)
        subprocess.run([initdb, "-D", data, "-U", "fieldshift", "--auth=scram-sha-256",
                        "--encoding=UTF8", "--locale=C", f"--pwfile={password_file}"], check=True)
    if not password_file.is_file():
        raise RuntimeError("Cannot open the existing Fieldshift database without its local password file.")
    password = password_file.read_text(encoding="ascii").strip()
    started_here = subprocess.run([pg_ctl, "status", "-D", data], capture_output=True).returncode != 0
    if started_here:
        subprocess.run([pg_ctl, "start", "-D", data, "-l", LOCAL / "postgres.log",
                        "-o", f"-h 127.0.0.1 -p {PG_PORT} -c shared_buffers=32MB", "-w"], check=True)
    try:
        yield f"postgresql+psycopg://fieldshift:{password}@127.0.0.1:{PG_PORT}/postgres", "local PostgreSQL"
    finally:
        if started_here and (data / "postmaster.pid").is_file():
            # Windows sends console interrupts to PostgreSQL as well as Python.
            # It can finish shutting down between the PID check and pg_ctl.
            stopped = subprocess.run([pg_ctl, "stop", "-D", data, "-m", "fast", "-w"], capture_output=True)
            if stopped.returncode and (data / "postmaster.pid").is_file():
                raise RuntimeError(stopped.stderr.decode(errors="replace").strip() or "Could not stop the local database.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=8137)
    storage = parser.add_mutually_exclusive_group()
    storage.add_argument("--sqlite", action="store_true", help="Use the separate local SQLite demo database.")
    storage.add_argument("--configured-db", action="store_true", help="Use DATABASE_URL for an explicitly chosen office.")
    args = parser.parse_args()
    if not (ROOT / "frontend/dist/ngsw.json").is_file():
        parser.error("Build the Angular app first. From frontend, run npm ci and npm run build.")
    with socket.socket() as listener:
        try:
            listener.bind(("127.0.0.1", args.port))
        except OSError:
            parser.exit(1, f"Port {args.port} is unavailable. Check the existing local app or choose --port.\n")
        with local_database(args.sqlite, args.configured_db) as (url, label):
            os.environ["DATABASE_URL"] = url
            port = listener.getsockname()[1]
            print(f"Fieldshift is opening at http://127.0.0.1:{port}/ using {label}.", flush=True)
            server = uvicorn.Server(uvicorn.Config("main:app", access_log=False))
            try:
                asyncio.run(server.serve(sockets=[listener]))
            except KeyboardInterrupt:
                return
            if not server.started:
                sys.exit(1)


if __name__ == "__main__":
    main()
