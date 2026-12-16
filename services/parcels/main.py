"""Parcels: books parcel deliveries and announces them on RabbitMQ so that
tracking and notifications react."""
import asyncio
import json
import uuid
from contextlib import asynccontextmanager
from decimal import Decimal
from typing import Annotated

import aio_pika
from fastapi import FastAPI, Header, HTTPException
from pydantic import BaseModel, Field, StringConstraints

from common import add_common_routes, create_tables, log, make_pool, must_env, serve

RABBITMQ_URL = must_env("RABBITMQ_URL")
BASE_PRICE = Decimal("5.00")
PRICE_PER_KG = Decimal("2.00")
pool = make_pool()
broker = None
exchange = None

TABLES = """
CREATE TABLE IF NOT EXISTS parcels (
    id          SERIAL PRIMARY KEY,
    user_id     INT NOT NULL,
    description TEXT NOT NULL,
    pickup      TEXT NOT NULL,
    dropoff     TEXT NOT NULL,
    weight_kg   NUMERIC(5,2) NOT NULL,
    price       NUMERIC(8,2) NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
)
"""
COLUMNS = """id, description, pickup, dropoff, weight_kg::float AS "weightKg",
             price::float AS price, created_at AS "createdAt" """


async def connect_broker() -> None:
    """Connect in the background; after that aio-pika reconnects by itself."""
    global broker, exchange
    while True:
        try:
            broker = await aio_pika.connect_robust(RABBITMQ_URL)
            channel = await broker.channel()  # publisher confirms are on by default
            exchange = await channel.declare_exchange("events", aio_pika.ExchangeType.TOPIC, durable=True)
            log("info", "connected to broker")
            return
        except Exception as err:
            log("warn", "broker unavailable, retrying", error=str(err))
            if broker:
                await broker.close()
            await asyncio.sleep(2)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    await create_tables(pool, TABLES)
    task = asyncio.create_task(connect_broker())
    yield
    task.cancel()
    if broker:
        await broker.close()
    await pool.close()


app = FastAPI(title="parcels", lifespan=lifespan)


async def is_ready() -> bool:
    async with pool.connection(timeout=2) as db:
        await db.execute("SELECT 1")
    return exchange is not None and broker.connected.is_set()


add_common_routes(app, is_ready)

# The gateway sets X-User-Id after checking the login token.
UserId = Annotated[int, Header(alias="X-User-Id", ge=1)]
Text = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=300)]


class NewParcel(BaseModel):
    description: Text
    pickup: Text
    dropoff: Text
    weightKg: Decimal = Field(gt=0, le=50, decimal_places=2)


@app.get("/parcels")
async def list_parcels(user_id: UserId):
    async with pool.connection() as db:
        return await (await db.execute(
            f"SELECT {COLUMNS} FROM parcels WHERE user_id = %s ORDER BY id DESC LIMIT 50", (user_id,))).fetchall()


@app.post("/parcels", status_code=201)
async def book_parcel(body: NewParcel, user_id: UserId):
    price = BASE_PRICE + PRICE_PER_KG * body.weightKg
    try:
        # Leaving the block commits, so this happens only after the event is
        # published and no parcel is left without a delivery.
        async with pool.connection() as db:
            parcel = await (await db.execute(
                f"""INSERT INTO parcels (user_id, description, pickup, dropoff, weight_kg, price)
                    VALUES (%s, %s, %s, %s, %s, %s) RETURNING {COLUMNS}""",
                (user_id, body.description, body.pickup, body.dropoff, body.weightKg, price))).fetchone()
            if exchange is None or not broker.connected.is_set():
                raise RuntimeError("broker not connected")
            event = {"id": str(uuid.uuid4()), "type": "parcel.booked", "kind": "parcel",
                     "refId": parcel["id"], "userId": user_id}
            await exchange.publish(
                aio_pika.Message(json.dumps(event).encode(), content_type="application/json",
                                 delivery_mode=aio_pika.DeliveryMode.PERSISTENT),
                routing_key=event["type"], timeout=5)
    except Exception as err:
        log("error", "could not book parcel", error=str(err))
        raise HTTPException(503, "could not book the parcel, please try again")
    return parcel


if __name__ == "__main__":
    serve(app, 8004)
