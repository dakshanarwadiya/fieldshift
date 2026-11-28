"""Serve the real API and built app against an empty, disposable SQLite office."""
import asyncio
import os
from pathlib import Path
import socket
import sys
from tempfile import TemporaryDirectory

import uvicorn

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

def main():
    from backend.app import create_app
    with TemporaryDirectory(prefix="fieldshift-e2e-") as temp, socket.socket() as sock:
        db = Path(temp) / "test.sqlite3"
        app = create_app(f"sqlite:///{db.as_posix()}")
        sock.bind(("127.0.0.1", 0))
        server = uvicorn.Server(uvicorn.Config(app, log_level="warning", access_log=False))

        # Close cleanly so the SQLite connection is disposed before removing the directory.
        stop_path = "/__qa/stop/" + os.urandom(16).hex()
        @app.middleware("http")
        async def stop_preview(request, call_next):
            if request.url.path == stop_path and request.method == "POST":
                from fastapi.responses import Response
                server.should_exit = True
                return Response(status_code=204)
            return await call_next(request)

        print(f"PREVIEW http://127.0.0.1:{sock.getsockname()[1]} {stop_path}", flush=True)
        asyncio.run(server.serve(sockets=[sock]))


if __name__ == "__main__":
    main()
