"""Logging, configuration, database and metrics helpers."""
import asyncio
import json
import os
import sys
import time
from datetime import datetime, timezone

import uvicorn
from fastapi import FastAPI, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse, PlainTextResponse
from prometheus_client import CONTENT_TYPE_LATEST, Counter, Histogram, generate_latest
from psycopg.rows import dict_row
from psycopg_pool import AsyncConnectionPool
from starlette.exceptions import HTTPException

SERVICE = "notifications"
REQUESTS = Counter("http_requests_total", "HTTP requests handled.", ["method", "route", "status"])
DURATION = Histogram("http_request_duration_seconds", "HTTP request duration.", ["method", "route"])


def log(level: str, msg: str, **extra) -> None:
    entry = {"time": datetime.now(timezone.utc).isoformat(), "level": level, "service": SERVICE, "msg": msg}
    print(json.dumps(entry | extra), flush=True)


def must_env(name: str) -> str:
    value = os.environ.get(name)
    if not value:
        log("error", "missing environment variable", name=name)
        sys.exit(1)
    return value


def make_pool() -> AsyncConnectionPool:
    return AsyncConnectionPool(
        must_env("DATABASE_URL"), open=False, min_size=1, max_size=5, timeout=5,
        check=AsyncConnectionPool.check_connection, kwargs={"row_factory": dict_row},
    )


async def create_tables(pool: AsyncConnectionPool, *statements: str) -> None:
    """Wait for the database, then create the tables. The lock stops two
    replicas that start together from creating the same table at once."""
    await pool.open()
    while True:
        try:
            async with pool.connection() as db:
                await db.execute("SELECT pg_advisory_xact_lock(1)")
                for statement in statements:
                    await db.execute(statement)
            return
        except Exception as err:
            log("warn", "waiting for database", error=str(err))
            await asyncio.sleep(2)


def add_common_routes(app: FastAPI, is_ready) -> None:
    """Add probes, metrics, request logging and a uniform error format."""

    @app.get("/healthz", response_class=PlainTextResponse, include_in_schema=False)
    async def healthz():
        return "ok"

    @app.get("/readyz", response_class=PlainTextResponse, include_in_schema=False)
    async def readyz():
        try:
            if await is_ready():
                return "ok"
        except Exception:
            pass
        return PlainTextResponse("not ready", status_code=503)

    @app.get("/metrics", include_in_schema=False)
    async def metrics():
        return Response(generate_latest(), media_type=CONTENT_TYPE_LATEST)

    @app.exception_handler(HTTPException)
    async def http_error(_request: Request, err: HTTPException):
        return JSONResponse({"error": err.detail}, status_code=err.status_code)

    @app.exception_handler(RequestValidationError)
    async def validation_error(_request: Request, err: RequestValidationError):
        first = err.errors()[0]
        return JSONResponse({"error": f"{first['loc'][-1]}: {first['msg']}"}, status_code=400)

    @app.middleware("http")
    async def observe(request: Request, call_next):
        if request.url.path in ("/healthz", "/readyz", "/metrics"):
            return await call_next(request)
        start = time.perf_counter()
        try:
            response = await call_next(request)
        except Exception as err:
            log("error", "request failed", error=str(err))
            response = JSONResponse({"error": "internal error"}, status_code=500)
        seconds = time.perf_counter() - start
        route = getattr(request.scope.get("route"), "path", "unmatched")
        REQUESTS.labels(request.method, route, response.status_code).inc()
        DURATION.labels(request.method, route).observe(seconds)
        log("info", "request", method=request.method, path=request.url.path,
            status=response.status_code, ms=round(seconds * 1000))
        return response


def serve(app: FastAPI, default_port: int) -> None:
    port = int(os.environ.get("PORT", default_port))
    uvicorn.run(app, host="0.0.0.0", port=port, access_log=False, timeout_graceful_shutdown=10)
