import json
import os
from contextlib import asynccontextmanager
from threading import Lock
from typing import Annotated, Literal
from uuid import UUID

from fastapi import FastAPI, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, ConfigDict, Field, StringConstraints
from sqlalchemy import select
from sqlalchemy.exc import SQLAlchemyError
from starlette.middleware.trustedhost import TrustedHostMiddleware

from . import intake, store
from .data import TECHNICIANS, Technician
from .http_policy import LocalWritePolicy
from . import public_demo

Version = Annotated[int, Field(strict=True, ge=1, le=2_147_483_647)]
NoteText = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=2000, pattern=r"^[^\x00]+$")]


class Change(BaseModel):
    model_config = ConfigDict(extra="forbid")
    base_version: Version


class Completion(Change):
    operation_id: UUID
    author: Technician
    note: NoteText


class Assignment(Change):
    assignee: Technician


class Resolution(Change):
    operation_id: UUID
    decision: Literal["keep", "accept"]


class Note(BaseModel):
    operation_id: UUID
    author: Technician
    text: str
    state: Literal["applied", "conflict", "kept", "accepted"]
    created_at: str


class Order(BaseModel):
    id: str
    title: str
    site: str
    area: str
    asset: str
    priority: Literal["high", "normal", "low"]
    assignee: Technician
    status: Literal["assigned", "completed"]
    version: int
    description: str
    notes: list[Note]


class Board(BaseModel):
    office_id: UUID
    technicians: list[Technician]
    orders: list[Order]


class Acknowledgment(BaseModel):
    outcome: Literal["applied", "conflict"]
    order: Order


def create_app(database_url=None):
    url = database_url or os.environ.get("DATABASE_URL")
    hosted = os.environ.get("VERCEL") == "1" or os.environ.get("FIELDSHIFT_PUBLIC_DEMO") == "1"
    demo = public_demo.PublicDemo(url) if hosted else None
    startup = Lock()

    def ready():
        # Serverless ASGI adapters may start serving without a lifespan event.
        if not hasattr(app.state, "engine"):
            with startup:
                if not hasattr(app.state, "engine"):
                    engine = store.open_engine(url, hosted=hosted)
                    try:
                        if demo:
                            demo.initialize(engine)
                        else:
                            app.state.office_id = store.initialize(engine)
                    except Exception:
                        engine.dispose()
                        raise
                    app.state.engine = engine
        return app.state.engine

    def write(request, quota_table=None):
        engine = ready()
        return demo.write(engine, request, quota_table) if demo else engine.begin()

    @asynccontextmanager
    async def lifespan(app):
        engine = ready()
        try:
            yield
        finally:
            engine.dispose()
            del app.state.engine

    app = FastAPI(title="Fieldshift", version="1.0", lifespan=lifespan)
    app.state.public_demo = demo

    @app.middleware("http")
    async def cache_policy(request, call_next):
        response = await call_next(request)
        # The offline client owns its IndexedDB snapshot. Browser HTTP caches
        # must not replay an obsolete order version when connectivity returns.
        response.headers["Cache-Control"] = "no-store" if request.url.path.startswith("/api/") else "no-cache"
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Content-Security-Policy"] = "frame-ancestors 'none'"
        return response

    app.add_middleware(LocalWritePolicy)
    app.add_middleware(TrustedHostMiddleware, allowed_hosts=demo.hosts if demo else ["localhost", "127.0.0.1", "[::1]"],
                       www_redirect=False)

    @app.exception_handler(RequestValidationError)
    async def invalid_input(_request, error):
        # Keep field-level feedback without returning a technician's submitted
        # text. JSON escaping also handles invalid Unicode in incoming keys.
        errors = [{k: item[k] for k in ("loc", "msg", "type")} for item in error.errors()]
        return Response(json.dumps({"detail": errors}), status_code=422, media_type="application/json")

    @app.exception_handler(SQLAlchemyError)
    async def storage_unavailable(_request, _error):
        return JSONResponse({"detail": "Storage is temporarily unavailable. Retry with the same operation ID."},
                            status_code=503, headers={"Retry-After": "2"})

    @app.get("/api/health")
    def health():
        with ready().connect() as conn:
            table = public_demo.offices if demo else store.orders
            conn.execute(select(table.c.id).limit(1))
        return {"status": "ok"}

    @app.get("/api/orders", response_model=Board)
    def board(request: Request, response: Response):
        engine = ready()
        if demo:
            office_id, orders = demo.board(engine, request, response)
        else:
            with engine.connect() as conn:
                office_id, orders = app.state.office_id, store.read_orders(conn)
        return {"office_id": office_id, "technicians": TECHNICIANS, "orders": orders}

    @app.post("/api/orders", response_model=Order, status_code=201, responses={200: {"description": "Previously created"}})
    def create_order(change: intake.NewOrder, request: Request, response: Response):
        with write(request, store.orders) as conn:
            order, created = intake.create_order(conn, change)
        response.status_code = 201 if created else 200
        return order

    @app.post("/api/orders/{order_id}/completion", response_model=Acknowledgment)
    def completion(order_id: str, change: Completion, request: Request):
        with write(request, store.notes) as conn:
            return store.complete(conn, order_id, change)

    @app.post("/api/orders/{order_id}/assign", response_model=Order)
    def assign(order_id: str, change: Assignment, request: Request):
        with write(request) as conn:
            return store.assign(conn, order_id, change)

    @app.post("/api/orders/{order_id}/resolve", response_model=Order)
    def resolve(order_id: str, change: Resolution, request: Request):
        with write(request) as conn:
            return store.resolve(conn, order_id, change)

    dist = store.ROOT / "frontend" / "dist"
    if (dist / "index.html").is_file():
        app.mount("/", StaticFiles(directory=dist, html=True), name="fieldshift")
    return app
