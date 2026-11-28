"""Create a dispatch ticket once, including when the browser retries a lost receipt."""
from hashlib import sha256
from typing import Annotated, Literal
from uuid import UUID

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, StringConstraints
from sqlalchemy import Column, Integer, String, Table, select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert

from . import store
from .data import Technician

Label = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=100, pattern=r"^[^\x00]+$")]
Brief = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=500, pattern=r"^[^\x00]+$")]


class NewOrder(BaseModel):
    model_config = ConfigDict(extra="forbid")
    request_id: UUID
    title: Label
    site: Label
    area: Label
    asset: Label
    priority: Literal["high", "normal", "low"]
    assignee: Technician
    description: Brief


intakes = Table(
    "fieldshift_intakes", store.metadata,
    Column("number", Integer, primary_key=True, autoincrement=True),
    Column("request_id", String(36), nullable=False, unique=True),
    Column("fingerprint", String(64), nullable=False),
)


def create_order(conn, submission):
    request_id = str(submission.request_id)
    fingerprint = sha256(submission.model_dump_json(exclude={"request_id"}).encode()).hexdigest()
    insert = pg_insert if conn.dialect.name == "postgresql" else sqlite_insert
    claim = insert(intakes).values(request_id=request_id, fingerprint=fingerprint)
    number = conn.execute(claim.on_conflict_do_nothing(index_elements=["request_id"])
                          .returning(intakes.c.number)).scalar_one_or_none()
    created = number is not None
    if not created:
        number, original = conn.execute(select(intakes.c.number, intakes.c.fingerprint)
                                        .where(intakes.c.request_id == request_id)).one()
        if original != fingerprint:
            raise HTTPException(409, "This creation request already belongs to a different work order.")
    # The six original sample orders occupy WO-1042 through WO-1047.
    order_id = f"WO-{1047 + number}"
    if created:
        fields = submission.model_dump(exclude={"request_id"})
        conn.execute(store.orders.insert().values(**fields, id=order_id, version=1, status="assigned"))
    return store.read_orders(conn, order_id)[0], created
