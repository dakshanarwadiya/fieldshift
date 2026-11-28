"""A cookie identifies a demo office. Only offices with saved work occupy a private schema."""

import hashlib
import hmac
import os
import re
import time
from contextlib import contextmanager
from uuid import UUID, uuid4

from fastapi import HTTPException
from sqlalchemy import BigInteger, Column, MetaData, String, Table, delete, func, select
from sqlalchemy.engine import make_url
from sqlalchemy.schema import CreateSchema, DropSchema

from . import store

COOKIE = "__Host-fieldshift-office"
LIFETIME = 7 * 24 * 60 * 60
MAX_OFFICES = 96
MAX_ORDERS = 32
MAX_NOTES = 96
registry = MetaData(schema="fieldshift_demo")
offices = Table("active_offices", registry, Column("id", String(36), primary_key=True),
                Column("expires", BigInteger, nullable=False, index=True))


def schema_name(office_id):
    # Only canonical, server-created UUIDs appear in identifiers.
    return "fieldshift_visitor_" + UUID(office_id).hex


class PublicDemo:
    def __init__(self, database_url):
        if not database_url or make_url(database_url).get_backend_name() not in ("postgres", "postgresql"):
            raise ValueError("The public demo requires a dedicated PostgreSQL DATABASE_URL.")
        key = os.environ.get("FIELDSHIFT_SESSION_SECRET", "").encode()
        if len(key) < 32:
            raise ValueError("The public demo requires a stable FIELDSHIFT_SESSION_SECRET of at least 32 bytes.")
        self.key = key
        self.hosts = list(dict.fromkeys(value.strip().lower() for name in (
            "FIELDSHIFT_PUBLIC_HOST", "VERCEL_PROJECT_PRODUCTION_URL", "VERCEL_URL", "VERCEL_BRANCH_URL",
        ) if (value := os.environ.get(name))))
        if not self.hosts or any(not re.fullmatch(r"[a-z0-9]+(?:[.\-][a-z0-9]+)*", host) for host in self.hosts):
            raise ValueError("Configure a trusted public demo hostname without a scheme, path, port or wildcard.")

    def initialize(self, engine):
        with engine.begin() as conn:
            conn.exec_driver_sql("SELECT pg_advisory_xact_lock(721583902)")
            conn.execute(CreateSchema(registry.schema, if_not_exists=True))
            registry.create_all(conn)

    def _signature(self, payload):
        return hmac.new(self.key, payload.encode("ascii"), hashlib.sha256).hexdigest()

    def session(self, request):
        token = request.cookies.get(COOKIE, "")
        if not re.fullmatch(r"[0-9a-f]{32}\.[0-9]{1,12}\.[0-9a-f]{64}", token):
            return None
        payload, signature = token.rsplit(".", 1)
        if not hmac.compare_digest(self._signature(payload), signature):
            return None
        identity, expires = payload.split(".")
        return (str(UUID(hex=identity)), int(expires)) if int(expires) > time.time() else None

    def board(self, engine, request, response):
        session = self.session(request)
        if session is None:
            identity, expires = uuid4(), int(time.time()) + LIFETIME
            payload = f"{identity.hex}.{expires}"
            response.set_cookie(COOKIE, f"{payload}.{self._signature(payload)}", max_age=LIFETIME,
                                path="/", secure=True, httponly=True, samesite="strict")
            return str(identity), [o | {"notes": []} for o in store.sample_orders()]
        office_id, _ = session
        with engine.begin() as conn:
            exists = conn.execute(select(offices.c.id).where(offices.c.id == office_id)
                                  .with_for_update(read=True)).scalar_one_or_none()
            if exists is None:
                return office_id, [o | {"notes": []} for o in store.sample_orders()]
            conn.execution_options(schema_translate_map={None: schema_name(office_id)})
            return office_id, store.read_orders(conn)

    @contextmanager
    def write(self, engine, request, quota_table=None):
        session = self.session(request)
        if session is None:
            raise HTTPException(428, "Open this office online before sending saved work.")
        office_id, expires = session
        expected = request.headers.getlist("x-fieldshift-office")
        if not expected:
            raise HTTPException(428, "Refresh the office before sending this update.")
        if expected != [office_id]:
            raise HTTPException(412, "This is a different office. Return to the original office to sync saved work.")

        with engine.begin() as conn:
            # All writes for one visitor serialize here, including quota checks.
            lookup = select(offices.c.id).where(offices.c.id == office_id).with_for_update()
            if conn.execute(lookup).scalar_one_or_none() is None:
                conn.exec_driver_sql("SELECT pg_advisory_xact_lock(721583903)")
                if conn.execute(lookup).scalar_one_or_none() is None:
                    self._create_office(conn, office_id, expires)
            conn.execution_options(schema_translate_map={None: schema_name(office_id)})
            yield conn
            if quota_table is not None:
                limit = MAX_ORDERS if quota_table is store.orders else MAX_NOTES
                count = conn.scalar(select(func.count()).select_from(quota_table))
                if count > limit:
                    name = "work orders" if quota_table is store.orders else "completion notes"
                    raise HTTPException(409, f"This demo office can hold up to {limit} {name}.")

    def _create_office(self, conn, office_id, expires):
        # Reclaim expired visitors only during provisioning; cap cleanup work per request.
        retired = conn.scalars(select(offices.c.id).where(offices.c.expires <= int(time.time()))
                               .order_by(offices.c.expires).limit(2).with_for_update()).all()
        for identity in retired:
            conn.execute(DropSchema(schema_name(identity), cascade=True))
            conn.execute(delete(offices).where(offices.c.id == identity))
        if conn.scalar(select(func.count()).select_from(offices)) >= MAX_OFFICES:
            raise HTTPException(503, "The public demo is at capacity. Try again later.")
        conn.execute(offices.insert().values(id=office_id, expires=expires))
        schema = schema_name(office_id)
        conn.execute(CreateSchema(schema))
        conn.execution_options(schema_translate_map={None: schema})
        store.seed_office(conn, office_id)
