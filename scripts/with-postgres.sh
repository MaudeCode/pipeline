#!/usr/bin/env bash
# Runs a command with a disposable Postgres: scripts/with-postgres.sh bun test
# TEST_DATABASE_URL reaches it from here, and CONTAINER_DATABASE_URL from another container; POSTGRES_CONTAINER is its
# container, which may be stopped and started. POSTGRES_IMAGE picks another version.
set -euo pipefail
image="${POSTGRES_IMAGE:-$(awk '/^FROM / {print $2}' "$(dirname "$0")/postgres.Dockerfile")}"
password=postgres-password-for-tests
options=(-d -e POSTGRES_PASSWORD="$password" -p 127.0.0.1::5432)
# Only the disposable suite can use volatile storage. Container smoke tests
# stop and restart this same server and need their databases to survive.
if [[ ${1:-} == bun && ${2:-} == test ]]; then
  options+=(--tmpfs /var/lib/postgresql/data)
fi
id="$(docker run "${options[@]}" "$image")"
trap 'docker rm -f -v "$id" >/dev/null' EXIT
# The server that sets the database up listens on no network, so an answer over it is from the one that stays.
ready() { docker exec -e PGPASSWORD="$password" "$id" psql -h 127.0.0.1 -U postgres -c 'SELECT 1' >/dev/null 2>&1; }
for _ in $(seq 60); do ready && break; sleep 0.5; done
ready || { docker logs "$id" >&2; exit 1; }
# Give the pool a visible name so the connection test catches dropped URL options.
TEST_DATABASE_URL="postgres://postgres:$password@$(docker port "$id" 5432/tcp | head -1)/postgres?application_name=pipeline-tests"
CONTAINER_DATABASE_URL="postgres://postgres:$password@$(docker inspect -f '{{.NetworkSettings.Networks.bridge.IPAddress}}' "$id"):5432/postgres"
export TEST_DATABASE_URL CONTAINER_DATABASE_URL
export POSTGRES_CONTAINER="$id"
"$@"
