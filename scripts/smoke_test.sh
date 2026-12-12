#!/usr/bin/env bash
#
# Smoke test for the alexa-mcp image.
#
# `docker build` cannot catch the failure modes that matter here: a server
# bound to the wrong interface and a Host allowlist that rejects the proxy both
# produce an image that builds, a container that starts, and a `/healthz` that
# answers 200 — so Docker reports the container **healthy** while every tool call
# fails. This drives real MCP traffic instead.
#
#   Phase 1  stateless handshake + tools/list + a real tools/call over a
#            NON-localhost Host, with no session id and with a fresh one per
#            request (claude.ai's connector), read-only by default
#   Phase 2  the DNS-rebinding guard both ways: allowed Host 200, foreign Host 421
#   Phase 3  the Pomerium gate: refuses to start without a JWKS URL, rejects a
#            request with no or a bogus assertion (401), keeps /healthz open
#   Phase 4  ALEXA_MCP_ALLOW_WRITE=1 registers the write tools
#   Phase 5  runs as non-root with a writable, empty /data (no token baked in)
#
# Usage:  IMAGE=ghcr.io/jb09/alexa-mcp:latest scripts/smoke_test.sh
#
# No Amazon account is needed: the handshake and tools/list are local, and the
# tools/call deliberately runs without a token to prove the call path reaches
# the tool and the token path is /data/alexa.json.
#
# To confirm the test can actually fail, temporarily change BIND in the
# Dockerfile or drop the guard in src/http.ts and re-run — phase 1 or 2 must go
# red. An assertion you have never seen fail is not a test.

set -euo pipefail

IMAGE="${IMAGE:-alexa-mcp:smoke-test}"
# Host port to publish on. Only the test talks to it; the deploy publishes nothing.
PORT="${PORT:-18080}"
# The Host header a proxied request arrives with. Deliberately NOT localhost.
ROUTE_HOST="${ROUTE_HOST:-alexa-mcp:8080}"
# A Host that must always be rejected once the guard is on.
FOREIGN_HOST="${FOREIGN_HOST:-attacker.example.com}"
CONTAINER="${CONTAINER:-alexa-mcp-smoke}"
URL="http://127.0.0.1:${PORT}/mcp"
PROTOCOL_VERSION="2025-06-18"
READ_TOOLS="alexa_list_routines alexa_get_routine alexa_list_scenes alexa_list_devices"
WRITE_TOOLS="alexa_create_routine alexa_update_routine alexa_rename_routine alexa_delete_routine"

WORK="$(mktemp -d)"
trap 'docker rm -f "$CONTAINER" >/dev/null 2>&1 || true; rm -rf "$WORK"' EXIT

fail() { echo "FAIL: $*" >&2; echo "--- container log ---" >&2; docker logs "$CONTAINER" 2>&1 | tail -40 >&2; exit 1; }
ok()   { echo "  ok: $*"; }

# Wait for a line in the container log (the daemon's log pipeline lags a few
# ms behind the process, so a single grep can lose the race on a busy runner).
wait_for_log() {
  local pattern="$1" deadline=$((SECONDS + ${2:-10}))
  while :; do
    if docker logs "$CONTAINER" 2>&1 | grep -q -- "$pattern"; then return 0; fi
    if [ "$SECONDS" -ge "$deadline" ]; then return 1; fi
    sleep 0.2
  done
}

# Start the container fresh. Extra args become `docker run` flags.
start_container() {
  docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  docker run -d --name "$CONTAINER" -p "127.0.0.1:${PORT}:8080" "$@" "$IMAGE" >/dev/null
  for _ in $(seq 1 40); do
    if curl -sf -o /dev/null "http://127.0.0.1:${PORT}/healthz"; then return 0; fi
    docker inspect -f '{{.State.Running}}' "$CONTAINER" 2>/dev/null | grep -q true \
      || fail "container exited during startup"
    sleep 0.5
  done
  fail "container never answered /healthz on port ${PORT}"
}

# POST a JSON-RPC message to /mcp. $1 Host header, $2 body, rest: extra curl args.
# Writes response headers to $WORK/h and the body to $WORK/b; echoes the status.
mcp_post() {
  local host="$1" body="$2"; shift 2
  curl -sS -o "$WORK/b" -D "$WORK/h" -w '%{http_code}' -X POST "$URL" \
    -H "Host: ${host}" -H 'Content-Type: application/json' \
    -H 'Accept: application/json, text/event-stream' \
    -H "MCP-Protocol-Version: ${PROTOCOL_VERSION}" "$@" --data-binary "$body"
}

# The streamable-HTTP transport answers in SSE frames; the JSON-RPC message is
# the `data:` payload.
sse_data() { sed -n 's/^data: //p' "$WORK/b"; }
has_session_header() { grep -qi '^mcp-session-id:' "$WORK/h"; }

INIT='{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"'"$PROTOCOL_VERSION"'","capabilities":{},"clientInfo":{"name":"smoke-test","version":"0"}}}'
LIST='{"jsonrpc":"2.0","id":2,"method":"tools/list"}'

assert_tools() { # $1 space-separated names that must be listed
  local tools; tools="$(sse_data | jq -r '.result.tools[].name')"
  for tool in $1; do
    grep -qx "$tool" <<<"$tools" || fail "tool '$tool' missing from tools/list (got: $(tr '\n' ' ' <<<"$tools"))"
  done
}

echo "==> Phase 1: stateless MCP over a non-localhost Host (guard off)"
start_container
wait_for_log 'HTTP listening on http://0.0.0.0:8080/mcp' \
  || fail "server did not bind 0.0.0.0:8080 — check BIND/PORT in the image"
ok "bound 0.0.0.0:8080"
wait_for_log 'write=off' 1 || fail "writes are not off by default"
ok "read-only by default"

code="$(mcp_post "$ROUTE_HOST" "$INIT")"
[ "$code" = "200" ] || fail "initialize returned $code (want 200) for Host: ${ROUTE_HOST}"
! has_session_header || fail "initialize returned an mcp-session-id — the transport is not stateless"
sse_data | jq -e '.result.serverInfo.name == "alexa-mcp"' >/dev/null || fail "unexpected initialize result: $(cat "$WORK/b")"
ok "initialize 200, no session issued"

code="$(mcp_post "$ROUTE_HOST" "$LIST")"
[ "$code" = "200" ] || fail "tools/list with no session header returned $code (want 200)"
assert_tools "$READ_TOOLS"
sse_data | jq -e '[.result.tools[].name] | index("alexa_create_routine") == null' >/dev/null \
  || fail "write tools are listed without ALEXA_MCP_ALLOW_WRITE=1"
ok "tools/list with no session header lists the read tools, no write tools"

for i in 1 2 3; do
  code="$(mcp_post "$ROUTE_HOST" "$LIST" -H "Mcp-Session-Id: $(cat /proc/sys/kernel/random/uuid)")"
  [ "$code" = "200" ] || fail "tools/list with a fresh Mcp-Session-Id returned $code (want 200)"
done
ok "a new Mcp-Session-Id on every request is accepted"

# A real invocation, not just discovery. With no token it must reach the tool
# and come back as a clean tool error naming the volume path.
code="$(mcp_post "$ROUTE_HOST" '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"alexa_list_routines","arguments":{}}}')"
[ "$code" = "200" ] || fail "tools/call returned $code (want 200)"
sse_data | jq -e '.result.isError == true and (.result.content[0].text | contains("/data/alexa.json"))' >/dev/null \
  || fail "tools/call without a token did not report the /data/alexa.json path: $(cat "$WORK/b")"
ok "tools/call reaches the tool; token path is /data/alexa.json"

code="$(curl -sS -o /dev/null -w '%{http_code}' -H "Host: ${ROUTE_HOST}" "$URL")"
[ "$code" = "405" ] || fail "GET /mcp returned $code (want 405 in stateless mode)"
ok "GET /mcp -> 405"

echo "==> Phase 2: DNS-rebinding guard, both directions"
start_container -e "MCP_ALLOWED_HOSTS=${ROUTE_HOST}"
wait_for_log "DNS-rebinding guard enabled — allowed hosts: ${ROUTE_HOST}" \
  || fail "startup log does not name the allowlist — did MCP_ALLOWED_HOSTS reach the container?"
ok "guard enabled for ${ROUTE_HOST}"

code="$(mcp_post "$ROUTE_HOST" "$INIT")"
[ "$code" = "200" ] || fail "allowed Host ${ROUTE_HOST} got $code (want 200) — allowlist too tight"
ok "allowed Host -> 200"

code="$(mcp_post "$FOREIGN_HOST" "$INIT")"
[ "$code" = "421" ] || fail "foreign Host ${FOREIGN_HOST} got $code (want 421) — guard not enforcing"
ok "foreign Host -> 421"

# The guard only covers /mcp, so a healthy healthz says nothing about tools.
code="$(curl -sS -o /dev/null -w '%{http_code}' -H "Host: ${FOREIGN_HOST}" "http://127.0.0.1:${PORT}/healthz")"
[ "$code" = "200" ] || fail "/healthz returned $code (want 200) — the liveness probe must stay open"
ok "/healthz stays 200 even for a rejected Host (why healthz alone proves nothing)"

echo "==> Phase 3: Pomerium identity gate"
docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
docker run -d --name "$CONTAINER" -e REQUIRE_POMERIUM_IDENTITY=true "$IMAGE" >/dev/null
for _ in $(seq 1 20); do
  docker inspect -f '{{.State.Running}}' "$CONTAINER" | grep -q false && break
  sleep 0.5
done
[ "$(docker inspect -f '{{.State.ExitCode}}' "$CONTAINER")" = "1" ] \
  || fail "gate on without POMERIUM_JWKS_URL did not refuse to start"
wait_for_log "POMERIUM_JWKS_URL is not set" 2 || fail "refusal does not explain the missing JWKS URL"
ok "gate on without a JWKS URL refuses to start"

# An unreachable JWKS is fine here: neither request below gets as far as a
# valid signature (test/http.test.mjs covers a real ES256 key set).
start_container -e REQUIRE_POMERIUM_IDENTITY=true \
  -e POMERIUM_JWKS_URL=http://127.0.0.1:9/.well-known/pomerium/jwks.json \
  -e POMERIUM_AUDIENCE=alexa-mcp.example.com
wait_for_log "Pomerium identity gate ENABLED" || fail "startup log does not report the gate"
code="$(mcp_post "$ROUTE_HOST" "$INIT")"
[ "$code" = "401" ] || fail "no assertion got $code (want 401)"
ok "no assertion -> 401"
code="$(mcp_post "$ROUTE_HOST" "$INIT" -H 'X-Pomerium-Assertion: not.a.jwt')"
[ "$code" = "401" ] || fail "bogus assertion got $code (want 401)"
ok "bogus assertion -> 401"
docker logs "$CONTAINER" 2>&1 | grep -q 'not.a.jwt' && fail "the assertion value was logged"
ok "rejected assertion not logged"
code="$(curl -sS -o /dev/null -w '%{http_code}' "http://127.0.0.1:${PORT}/healthz")"
[ "$code" = "200" ] || fail "/healthz returned $code behind the gate (want 200)"
ok "/healthz stays open behind the gate"

echo "==> Phase 4: writes are opt-in"
start_container -e ALEXA_MCP_ALLOW_WRITE=1
wait_for_log 'write=ON' || fail "ALEXA_MCP_ALLOW_WRITE=1 did not turn writes on"
code="$(mcp_post "$ROUTE_HOST" "$LIST")"
[ "$code" = "200" ] || fail "tools/list returned $code (want 200)"
assert_tools "$WRITE_TOOLS"
sse_data | jq -e '.result.tools[] | select(.name == "alexa_create_routine") | .inputSchema.properties.triggerUtterances.type == "array"' >/dev/null \
  || fail "alexa_create_routine does not take triggerUtterances"
ok "write tools listed; create takes triggerUtterances"

echo "==> Phase 5: non-root, writable empty /data"
docker run --rm --entrypoint sh "$IMAGE" -c '
  [ "$(id -u)" != 0 ] || { echo "runs as root"; exit 1; }
  [ -z "$(ls -A /data)" ] || { echo "/data is not empty in the image"; exit 1; }
  touch /data/.probe || { echo "/data not writable"; exit 1; }
  echo "  ok: uid $(id -u), /data empty and writable"
' || fail "runtime user / data volume check failed"

echo "PASS: smoke test green against ${IMAGE}"
