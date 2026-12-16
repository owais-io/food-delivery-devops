"""Notifications: listens to every event on RabbitMQ and stores a readable
message for the user."""
import asyncio
import json
from contextlib import asynccontextmanager
from typing import Annotated

import aio_pika
from fastapi import FastAPI, Header
from prometheus_client import Counter

from common import add_common_routes, create_tables, log, make_pool, must_env, serve

RABBITMQ_URL = must_env("RABBITMQ_URL")
pool = make_pool()
broker = None
consuming = False
EVENTS = Counter("events_consumed_total", "Events read from the queue.", ["type"])

TABLES = """
CREATE TABLE IF NOT EXISTS notifications (
    id         SERIAL PRIMARY KEY,
    event_id   TEXT NOT NULL UNIQUE,
    user_id    INT NOT NULL,
    message    TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
)
"""
SUBJECTS = {"food": "Food order", "parcel": "Parcel"}
TEXTS = {
    "order.placed": "has been placed",
    "parcel.booked": "has been booked",
    "delivery.picked_up": "was picked up by the courier",
    "delivery.on_the_way": "is on the way",
    "delivery.delivered": "has been delivered",
}


async def handle(message: aio_pika.abc.AbstractIncomingMessage) -> None:
    try:
        event = json.loads(message.body)
        text = f"{SUBJECTS[event['kind']]} #{event['refId']} {TEXTS[event['type']]}"
        row = (event["id"], event["userId"], text)
    except (ValueError, KeyError, TypeError) as err:
        log("error", "dropping invalid message", error=repr(err))
        await message.reject(requeue=False)
        return
    try:
        async with pool.connection() as db:
            # The same message may arrive twice; the unique id ignores repeats.
            await db.execute("INSERT INTO notifications (event_id, user_id, message) "
                             "VALUES (%s, %s, %s) ON CONFLICT DO NOTHING", row)
    except Exception as err:
        log("error", "could not save notification", error=str(err))
        await asyncio.sleep(1)
        await message.nack(requeue=True)
        return
    await message.ack()
    EVENTS.labels(event["type"]).inc()


async def consume() -> None:
    """Connect in the background; after that aio-pika reconnects by itself."""
    global broker, consuming
    while True:
        try:
            broker = await aio_pika.connect_robust(RABBITMQ_URL)
            channel = await broker.channel()
            await channel.set_qos(prefetch_count=10)
            exchange = await channel.declare_exchange("events", aio_pika.ExchangeType.TOPIC, durable=True)
            queue = await channel.declare_queue("notifications", durable=True)
            await queue.bind(exchange, routing_key="#")
            await queue.consume(handle)
            consuming = True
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
    task = asyncio.create_task(consume())
    yield
    task.cancel()
    if broker:
        await broker.close()
    await pool.close()


app = FastAPI(title="notifications", lifespan=lifespan)


async def is_ready() -> bool:
    async with pool.connection(timeout=2) as db:
        await db.execute("SELECT 1")
    return consuming and broker.connected.is_set()


add_common_routes(app, is_ready)


@app.get("/notifications")
async def list_notifications(user_id: Annotated[int, Header(alias="X-User-Id", ge=1)]):
    async with pool.connection() as db:
        return await (await db.execute(
            'SELECT id, message, created_at AS "createdAt" FROM notifications '
            "WHERE user_id = %s ORDER BY id DESC LIMIT 50", (user_id,))).fetchall()


if __name__ == "__main__":
    serve(app, 8006)
