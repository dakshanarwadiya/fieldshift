from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4

from fastapi import HTTPException
from sqlalchemy import (
    Column, ForeignKey, Integer, MetaData, String, Table, create_engine, event,
    select, update,
)
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.engine import make_url

from .data import WORK_ORDERS

ROOT = Path(__file__).resolve().parents[1]
metadata = MetaData()
office = Table(
    "fieldshift_office", metadata,
    Column("singleton", Integer, primary_key=True),
    Column("office_id", String(36), nullable=False),
)
orders = Table(
    "fieldshift_orders", metadata,
    Column("id", String(16), primary_key=True),
    Column("title", String(100), nullable=False),
    Column("site", String(100), nullable=False),
    Column("area", String(100), nullable=False),
    Column("asset", String(100), nullable=False),
    Column("priority", String(16), nullable=False),
    Column("assignee", String(80), nullable=False),
    Column("status", String(16), nullable=False),
    Column("version", Integer, nullable=False),
    Column("description", String(500), nullable=False),
)
notes = Table(
    "fieldshift_notes", metadata,
    Column("operation_id", String(36), primary_key=True),
    Column("order_id", ForeignKey(orders.c.id), nullable=False, index=True),
    Column("author", String(80), nullable=False),
    Column("base_version", Integer, nullable=False),
    Column("text", String(2000), nullable=False),
    Column("state", String(16), nullable=False),
    Column("created_at", String(32), nullable=False),
)


def open_engine(database_url, *, hosted=False):
    if not database_url:
        local = ROOT / ".local"
        local.mkdir(exist_ok=True)
        database_url = f"sqlite:///{local / 'fieldshift.sqlite3'}"
    url = make_url(database_url)
    if url.get_backend_name() in {"postgres", "postgresql"}:
        pool = {"pool_size": 2, "max_overflow": 2, "pool_timeout": 8} if hosted else {}
        return create_engine(url.set(drivername="postgresql+psycopg"), pool_pre_ping=True, **pool)
    if url.get_backend_name() != "sqlite" or url.database in (None, "", ":memory:"):
        raise ValueError("Use a file-backed SQLite database or a PostgreSQL URL for Fieldshift.")
    engine = create_engine(url, connect_args={"timeout": 15})
    @event.listens_for(engine, "connect")
    def configure_sqlite(dbapi_connection, _):
        dbapi_connection.execute("PRAGMA foreign_keys = ON")
    return engine


def insert_if_new(conn, table, values):
    statement = (pg_insert if conn.dialect.name == "postgresql" else sqlite_insert)(table)
    return statement.values(values).on_conflict_do_nothing(index_elements=list(table.primary_key.columns))


def initialize(engine):
    with engine.begin() as conn:
        # Serialize schema creation and seeding across workers on the first start.
        if conn.dialect.name == "sqlite":
            conn.exec_driver_sql("BEGIN IMMEDIATE")
        else:
            conn.exec_driver_sql("SELECT pg_advisory_xact_lock(721583901)")
        seed_office(conn, str(uuid4()))
        return conn.execute(select(office.c.office_id).where(office.c.singleton == 1)).scalar_one()


def sample_orders():
    fields = ("id", "title", "site", "area", "asset", "priority", "assignee", "description")
    return [dict(zip(fields, row, strict=True), status="assigned", version=1) for row in WORK_ORDERS]


def seed_office(conn, office_id):
    metadata.create_all(conn)
    conn.execute(insert_if_new(conn, office, {"singleton": 1, "office_id": office_id}))
    conn.execute(insert_if_new(conn, orders, sample_orders()))


def read_orders(conn, order_id=None):
    note_fields = ("operation_id", "author", "text", "state", "created_at")
    query = select(orders, *(notes.c[k] for k in note_fields)).select_from(
        orders.outerjoin(notes, orders.c.id == notes.c.order_id)
    ).order_by(orders.c.id, notes.c.created_at, notes.c.operation_id)
    if order_id is not None:
        query = query.where(orders.c.id == order_id)
    by_id = {}
    for row in conn.execute(query).mappings():
        if row["id"] not in by_id:
            by_id[row["id"]] = {column.name: row[column] for column in orders.c}
            by_id[row["id"]]["notes"] = []
        if row["operation_id"] is not None:
            by_id[row["id"]]["notes"].append({key: row[key] for key in note_fields})
    return list(by_id.values())


def lock_order(conn, order_id):
    # A write first takes the SQLite writer lock or the PostgreSQL row lock.
    # Every mutation on this order observes the latest committed version.
    row = conn.execute(
        update(orders).where(orders.c.id == order_id).values(version=orders.c.version)
        .returning(orders.c.assignee, orders.c.version, orders.c.status)
    ).mappings().one_or_none()
    if row is None:
        raise HTTPException(404, "Work order not found.")
    return row


def require_version(row, version):
    if row["version"] != version:
        raise HTTPException(409, "This order has changed. Refresh before trying again.")


def update_order(conn, order_id, **changes):
    conn.execute(update(orders).where(orders.c.id == order_id).values(changes | {"version": orders.c.version + 1}))
    return read_orders(conn, order_id)[0]


def complete(conn, order_id, submission):
    row = lock_order(conn, order_id)
    payload = dict(
        operation_id=str(submission.operation_id), order_id=order_id,
        author=submission.author, base_version=submission.base_version, text=submission.note,
    )
    can_apply = (row["assignee"] == submission.author and row["version"] == submission.base_version
                 and row["status"] == "assigned")
    outcome = "applied" if can_apply else "conflict"
    new_note = payload | {"state": outcome, "created_at": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")}
    added = conn.execute(insert_if_new(conn, notes, new_note).returning(notes.c.operation_id)).scalar_one_or_none()
    if added is None:
        saved = conn.execute(select(notes).where(notes.c.operation_id == payload["operation_id"])).mappings().one()
        if any(saved[key] != value for key, value in payload.items()):
            raise HTTPException(409, "This operation ID already belongs to a different submission.")
        # A resolved conflict still acknowledges the original conflict delivery.
        outcome = "applied" if saved["state"] == "applied" else "conflict"
        return {"outcome": outcome, "order": read_orders(conn, order_id)[0]}
    status = "completed" if can_apply else row["status"]
    return {"outcome": outcome, "order": update_order(conn, order_id, status=status)}


def assign(conn, order_id, change):
    row = lock_order(conn, order_id)
    require_version(row, change.base_version)
    if row["status"] == "completed":
        raise HTTPException(409, "A completed order cannot be reassigned.")
    if row["assignee"] == change.assignee:
        return read_orders(conn, order_id)[0]
    return update_order(conn, order_id, assignee=change.assignee)


def resolve(conn, order_id, change):
    row = lock_order(conn, order_id)
    require_version(row, change.base_version)
    state = "accepted" if change.decision == "accept" else "kept"
    changed = conn.execute(update(notes).where(
        notes.c.order_id == order_id, notes.c.operation_id == str(change.operation_id), notes.c.state == "conflict",
    ).values(state=state))
    if changed.rowcount != 1:
        raise HTTPException(409, "This order has no pending conflict for that submission.")
    return update_order(conn, order_id, status="completed" if state == "accepted" else row["status"])
