#!/usr/bin/env bash
# Runs IMAGE in fake-GitHub mode with a mounted data directory and checks readiness, the reported
# version, an authenticated API call, a manual dispatch, the MCP endpoint, and that the database
# lands on the mount. Run by with-postgres.sh, it imports that database into that Postgres and goes on there, and
# two-copies.ts, which needs Bun, updates, kills and cuts off two copies behind a proxy meanwhile.
set -euo pipefail
image="$1"
version="$2"
token=smoke-operator-token-0123456789
data="$(mktemp -d)"
name="pipeline-smoke-$$"
cleanup() {
  status=$?
  if (( status != 0 )); then docker logs "$name" 2>&1 | tail -50 >&2 || true; fi
  docker rm -f "$name" >/dev/null 2>&1 || true
  wait # The scenarios take down what they started.
  rm -rf "$data"
  exit "$status"
}
trap cleanup EXIT
# Keep the mount private and use its owner for every container that writes it.
mount=(--user "$(id -u):$(id -g)" -v "$data:/data")
database=()
if [[ -n "${CONTAINER_DATABASE_URL:-}" ]]; then
  printf '%s\n' "$CONTAINER_DATABASE_URL" > "$data/database-url"
  database=(-e DATABASE_URL_FILE=/data/database-url)
fi
scenarios=(update kill)
pids=()
if (( ${#database[@]} )); then
  for scenario in "${scenarios[@]}"; do
    bun scripts/two-copies.ts "$image" "$scenario" >"$data/$scenario.log" 2>&1 &
    pids+=($!)
  done
fi
start() {
  docker run -d --name "$name" -p 127.0.0.1:0:8080 "${mount[@]}" \
    -e FAKE_GITHUB=1 -e OPERATOR_TOKEN="$token" -e COOKIE_SECURE=false "$@" "$image" >/dev/null
  base="http://$(docker port "$name" 8080/tcp)"
  for _ in $(seq 30); do
    if [[ "$(curl -s --max-time 2 -o "$data/ready" -w '%{http_code}' "$base/readyz")" == 200 ]]; then
      return 0
    fi
    sleep 1
  done
  echo "$base/readyz did not return HTTP 200" >&2
  return 1
}
start
ready="$(cat "$data/ready")"
echo "$ready"
[[ "$(jq -r .version <<<"$ready")" == "$version" ]] || { echo "Expected version $version" >&2; exit 1; }
api=(curl -fsS -H "Authorization: Bearer $token" -H "Content-Type: application/json")
"${api[@]}" -d '{"name":"Smoke","repository":"example-org/api","workflow":"nightly.yml","ref":"main","cron":"0 3 * * *","timezone":"UTC"}' \
  "$base/api/schedules" | jq -r .schedule.id > "$data/schedule-id"
test -s "$data/scheduler.sqlite"
if (( ${#database[@]} )); then
  docker stop "$name" >/dev/null
  docker rm "$name" >/dev/null
  docker run --rm "${mount[@]}" "${database[@]}" "$image" bun src/import-sqlite.ts /data/scheduler.sqlite
  rm "$data"/scheduler.sqlite*
  start "${database[@]}"
fi
state="$("${api[@]}" -X POST "$base/api/schedules/$(cat "$data/schedule-id")/trigger" | jq -r .occurrence.latestAttempt.dispatch.state)"
[[ "$state" == accepted ]] || { echo "Manual dispatch was $state" >&2; exit 1; }
# The tool inventory is owned by test/mcp.test.ts; here the image only has to serve it.
tools="$("${api[@]}" -H "Accept: application/json, text/event-stream" -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' \
  "$base/mcp" | sed -n 's/^data: //p' | jq -r '.result.tools[].name')"
grep -qx create_schedule <<<"$tools" || { echo "MCP listed: $tools" >&2; exit 1; }
if (( ${#database[@]} )); then
  test ! -e "$data/scheduler.sqlite"
  docker rm -f "$name" >/dev/null
  failed=()
  for i in "${!scenarios[@]}"; do
    wait "${pids[$i]}" || failed+=("${scenarios[$i]}")
    cat "$data/${scenarios[$i]}.log"
  done
  (( ! ${#failed[@]} )) || { echo "Two copies failed: ${failed[*]}" >&2; exit 1; }
  # Only outage stops the shared server. Run it once all other clients have finished.
  bun scripts/two-copies.ts "$image" outage
fi
echo "Smoke test passed for $image ($version)"
