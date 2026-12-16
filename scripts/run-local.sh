#!/usr/bin/env bash
# Runs the whole app on this machine for development. Ctrl+C stops it all.
# Databases and RabbitMQ run in throwaway Docker containers (data is NOT kept);
# the services run as normal processes. Logs go to .run/<name>.log.
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT=$PWD
mkdir -p .run

DBS=(users restaurants orders parcels tracking notifications)
declare -A DB_PORT=([users]=5541 [restaurants]=5542 [orders]=5543 [parcels]=5544 [tracking]=5545 [notifications]=5546)
PIDS=()
CONTAINERS=()

cleanup() {
  trap - EXIT INT TERM
  echo "Stopping..."
  for pid in "${PIDS[@]}"; do kill "$pid" 2>/dev/null || true; done
  wait || true
  for name in "${CONTAINERS[@]}"; do docker rm -f "$name" >/dev/null 2>&1 || true; done
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

container() { # name, then docker run arguments
  local name=$1; shift
  docker run -d --name "$name" "$@" >/dev/null
  CONTAINERS+=("$name")
}

start() { # name, folder, command...
  local name=$1 dir=$2; shift 2
  (cd "$dir" && exec "$@") >"$ROOT/.run/$name.log" 2>&1 &
  PIDS+=($!)
}

echo "Starting databases and RabbitMQ..."
for db in "${DBS[@]}"; do
  container "fooddel-local-$db-db" -p "127.0.0.1:${DB_PORT[$db]}:5432" \
    -e POSTGRES_USER=app -e POSTGRES_PASSWORD=local -e POSTGRES_DB="$db" postgres:17
done
container fooddel-local-rabbitmq -p 127.0.0.1:5672:5672 -p 127.0.0.1:15672:15672 rabbitmq:4-management

echo "Installing dependencies..."
for s in services/users services/orders frontend; do
  [ -d "$s/node_modules" ] || npm --prefix "$s" ci --silent
done
for s in restaurants parcels notifications; do
  [ -d "services/$s/.venv" ] || python3 -m venv "services/$s/.venv"
  "services/$s/.venv/bin/pip" install -q -r "services/$s/requirements.txt"
done
for s in gateway tracking; do (cd "services/$s" && go build -o "$ROOT/.run/$s" .); done

echo "Starting services..."
db_url() { echo "postgresql://app:local@127.0.0.1:${DB_PORT[$1]}/$1"; }
export JWT_SECRET=local-development-only-secret-do-not-deploy
export RABBITMQ_URL=amqp://guest:guest@127.0.0.1:5672/
export USERS_URL=http://127.0.0.1:8001 RESTAURANTS_URL=http://127.0.0.1:8002 ORDERS_URL=http://127.0.0.1:8003
export PARCELS_URL=http://127.0.0.1:8004 TRACKING_URL=http://127.0.0.1:8005 NOTIFICATIONS_URL=http://127.0.0.1:8006
unset PORT

for s in users orders; do DATABASE_URL=$(db_url $s) start $s services/$s node index.js; done
for s in restaurants parcels notifications; do DATABASE_URL=$(db_url $s) start $s services/$s .venv/bin/python main.py; done
DATABASE_URL=$(db_url tracking) start tracking services/tracking "$ROOT/.run/tracking"
start gateway services/gateway "$ROOT/.run/gateway"
start frontend frontend node_modules/.bin/vite

for port in 8000 8001 8002 8003 8004 8005 8006; do
  for attempt in $(seq 60); do
    curl -fs "http://127.0.0.1:$port/readyz" >/dev/null 2>&1 && break
    if [ "$attempt" = 60 ]; then echo "Port $port did not become ready, see .run/*.log"; exit 1; fi
    sleep 1
  done
done
echo "Ready: http://localhost:5173  (RabbitMQ: http://localhost:15672, guest/guest)"
wait
