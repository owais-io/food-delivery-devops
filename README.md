# Food & Parcel Delivery

## DevOps work (written by me)

This project is made with the purpose of demonstration of my DevOps and Cloud Engineering Skills. 

## The application (AI-assisted)

A small microservices app for ordering food and sending parcels. A simulated
courier moves every delivery from *placed* to *delivered*.

```
browser ── frontend (React)
              │ /api
           gateway ──┬── users          PostgreSQL
                     ├── restaurants    PostgreSQL
                     ├── orders         PostgreSQL  ── reads menus from restaurants
                     ├── parcels        PostgreSQL
                     ├── tracking       PostgreSQL
                     └── notifications  PostgreSQL

orders, parcels ──▶ RabbitMQ ──▶ tracking ──▶ RabbitMQ ──▶ notifications
                        └──────────────────────────────────────▲
```

Each service has its own PostgreSQL server.

### Services

| Service | Language | Port | Start command | Required environment variables |
|---|---|---|---|---|
| gateway | Go 1.26 | 8000 | the built binary | `JWT_SECRET`, `USERS_URL`, `RESTAURANTS_URL`, `ORDERS_URL`, `PARCELS_URL`, `TRACKING_URL`, `NOTIFICATIONS_URL` |
| users | Node 20 | 8001 | `node index.js` | `DATABASE_URL`, `JWT_SECRET` (same value as gateway) |
| restaurants | Python 3.14 | 8002 | `python main.py` | `DATABASE_URL` |
| orders | Node 20 | 8003 | `node index.js` | `DATABASE_URL`, `RABBITMQ_URL`, `RESTAURANTS_URL` |
| parcels | Python 3.14 | 8004 | `python main.py` | `DATABASE_URL`, `RABBITMQ_URL` |
| tracking | Go 1.26 | 8005 | the built binary | `DATABASE_URL`, `RABBITMQ_URL` |
| notifications | Python 3.14 | 8006 | `python main.py` | `DATABASE_URL`, `RABBITMQ_URL` |
| frontend | React (Vite) | – | `npm run build`, then serve `dist/` | none |

Optional: `PORT` changes the port of any service, and `STEP_SECONDS`
(tracking, default 10) sets the time between delivery steps.

URL formats: `postgresql://user:password@host:5432/dbname`,
`amqp://user:password@host:5672/`, `http://host:port`.

### Run locally

Needs Docker (for PostgreSQL and RabbitMQ), Node 20+, Python 3 and Go.

```bash
./scripts/run-local.sh      # then open http://localhost:5173, Ctrl+C to stop
./scripts/smoke_test.py     # in a second terminal: end-to-end test
```

Local data is thrown away when the script stops. Logs are in `.run/`.

### Useful to know when deploying

- `GET /healthz`: the process is running. It does not check dependencies.
- `GET /readyz`: the database and RabbitMQ are reachable, where used.
- `GET /metrics`: Prometheus metrics.
- Services wait for their database before opening their port, so allow time
  for that at startup. They create their own tables.
- They reconnect by themselves if the database or RabbitMQ restarts.
- `SIGTERM` shuts every service down cleanly.
- Logs go to stdout, mostly as JSON lines.
- The services keep no state on disk, only in PostgreSQL and RabbitMQ.
- The services trust the `X-User-Id` header that the gateway sets, so only the
  gateway should be reachable from outside.
- Whatever serves the frontend must also send `/api` to the gateway on the same
  address.
