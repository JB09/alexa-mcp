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
#   Phase 1  2025-era stateless handshake + tools/list + a real tools/call over
#            a NON-localhost Host, with no session id and with a fresh one per
#            request (claude.ai's connector), read-only by default, and the
#            login watch reporting that there is no Amazon login yet
#   Phase 2  MCP 2026-07-28: server/discover, tools/list and tools/call with no
#            initialize and no session, the tools/list cache hint, and -32020
#            when a standard header disagrees with the body
#   Phase 3  the DNS-rebinding guard both ways: allowed Host 200, foreign Host 421
#   Phase 4  the Pomerium gate: refuses to start without a JWKS URL, rejects a
#            request with no or a bogus assertion (401), keeps /healthz open
#   Phase 5  ALEXA_MCP_ALLOW_WRITE=1 registers the write tools; a write call
#            without confirm:true is refused
#   Phase 6  runs as non-root with a writable, empty /data (no token baked in)
#
# Usage:  IMAGE=ghcr.io/jb09/alexa-mcp:latest scripts/smoke_test.sh
#
# No Amazon account is needed: the handshake and tools/list are local, and the
# tools/call deliberately runs without a token to prove the call path reaches
# the tool and the token path is /data/alexa.json.
#
# To confirm the test can actually fail, temporarily change BIND in the
# Dockerfile or drop the guard in src/http.ts and re-run — phase 1 or 3 must go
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
MODERN_VERSION="2026-07-28"
READ_TOOLS="alexa_list_routines alexa_get_routine alexa_list_scenes alexa_list_devices alexa_get_guide"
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

# A 2026-07-28 request: no initialize, no session. The protocol version, client
# info and capabilities ride in params._meta, and the standard headers must
# agree with the body. $1 Host, $2 method, $3 params JSON (without _meta), rest:
# extra curl args (they come last, so a test can override a standard header).
mcp_modern() {
  local host="$1" method="$2" params="$3"; shift 3
  local name; name="$(jq -r '.name // empty' <<<"$params")"
  local body; body="$(jq -cn --arg m "$method" --arg v "$MODERN_VERSION" --argjson p "$params" \
    '{jsonrpc:"2.0", id:9, method:$m, params:($p + {_meta:{
       "io.modelcontextprotocol/protocolVersion":$v,
       "io.modelcontextprotocol/clientInfo":{name:"smoke-test",version:"0"},
       "io.modelcontextprotocol/clientCapabilities":{}}})}')"
  curl -sS -o "$WORK/b" -D "$WORK/h" -w '%{http_code}' -X POST "$URL" \
    -H "Host: ${host}" -H 'Content-Type: application/json' \
    -H 'Accept: application/json, text/event-stream' \
    -H "MCP-Protocol-Version: ${MODERN_VERSION}" -H "Mcp-Method: ${method}" \
    ${name:+-H "Mcp-Name: ${name}"} "$@" --data-binary "$body"
}

# The JSON-RPC message in the last response: 2025-era answers come as SSE frames
# (the `data:` payload), 2026-07-28 answers as plain JSON unless they stream.
sse_data() {
  if grep -qi '^content-type: *application/json' "$WORK/h"; then cat "$WORK/b"; else sed -n 's/^data: //p' "$WORK/b"; fi
}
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
wait_for_log 'LOG IN AGAIN: There is no Amazon login yet' 15 \
  || fail "the login watch did not report the missing login"
ok "login watch reports the missing login"

code="$(mcp_post "$ROUTE_HOST" "$INIT")"
[ "$code" = "200" ] || fail "initialize returned $code (want 200) for Host: ${ROUTE_HOST}"
! has_session_header || fail "initialize returned an mcp-session-id — the transport is not stateless"
sse_data | jq -e '.result.serverInfo.name == "alexa-mcp"' >/dev/null || fail "unexpected initialize result: $(cat "$WORK/b")"
ok "initialize 200, no session issued"
sse_data | jq -e '.result.instructions | contains("alexa_get_guide")' >/dev/null \
  || fail "initialize sent no instructions pointing to alexa_get_guide: $(cat "$WORK/b")"
ok "initialize sends the server instructions"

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

# The guide is a file copied into the image (docs/), not compiled code, so only
# the built image can show it is there.
code="$(mcp_post "$ROUTE_HOST" '{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"alexa_get_guide","arguments":{}}}')"
[ "$code" = "200" ] || fail "tools/call alexa_get_guide returned $code (want 200)"
sse_data | jq -e '(.result.isError | not) and (.result.content[0].text | startswith("# Alexa routines for Home Assistant"))' >/dev/null \
  || fail "alexa_get_guide did not return the guide (docs/ missing from the image?): $(head -c 300 "$WORK/b")"
ok "alexa_get_guide serves the guide from the image"

code="$(curl -sS -o /dev/null -w '%{http_code}' -H "Host: ${ROUTE_HOST}" "$URL")"
[ "$code" = "405" ] || fail "GET /mcp returned $code (want 405 in stateless mode)"
ok "GET /mcp -> 405"

echo "==> Phase 2: MCP 2026-07-28 (stateless by design)"
code="$(mcp_modern "$ROUTE_HOST" server/discover '{}')"
[ "$code" = "200" ] || fail "2026-07-28 server/discover returned $code (want 200): $(cat "$WORK/b")"
sse_data | jq -e --arg v "$MODERN_VERSION" '(.result.supportedVersions | index($v)) != null' >/dev/null \
  || fail "server/discover does not offer ${MODERN_VERSION}: $(cat "$WORK/b")"
ok "server/discover offers ${MODERN_VERSION}"

code="$(mcp_modern "$ROUTE_HOST" tools/list '{}')"
[ "$code" = "200" ] || fail "2026-07-28 tools/list returned $code (want 200): $(cat "$WORK/b")"
! has_session_header || fail "2026-07-28 tools/list returned an mcp-session-id"
assert_tools "$READ_TOOLS"
sse_data | jq -e '.result.cacheScope == "public" and (.result.ttlMs | type == "number" and . > 0)' >/dev/null \
  || fail "2026-07-28 tools/list is missing the public cache hint: $(head -c 300 "$WORK/b")"
ok "tools/list with no initialize or session; cache hint public, ttlMs $(sse_data | jq '.result.ttlMs')"

code="$(mcp_modern "$ROUTE_HOST" tools/call '{"name":"alexa_list_routines","arguments":{}}')"
[ "$code" = "200" ] || fail "2026-07-28 tools/call returned $code (want 200): $(cat "$WORK/b")"
sse_data | jq -e '.result.isError == true and (.result.content[0].text | contains("/data/alexa.json"))' >/dev/null \
  || fail "2026-07-28 tools/call did not reach the tool: $(cat "$WORK/b")"
ok "tools/call reaches the tool"

code="$(mcp_modern "$ROUTE_HOST" tools/list '{}' -H 'Mcp-Method: prompts/list')"
[ "$code" = "400" ] || fail "a Mcp-Method header that disagrees with the body got $code (want 400)"
sse_data | jq -e '.error.code == -32020' >/dev/null || fail "header mismatch is not -32020: $(cat "$WORK/b")"
ok "Mcp-Method/body mismatch -> 400 / -32020"

echo "==> Phase 3: DNS-rebinding guard, both directions"
start_container -e "MCP_ALLOWED_HOSTS=${ROUTE_HOST}"
wait_for_log "DNS-rebinding guard enabled — allowed hosts: ${ROUTE_HOST}" \
  || fail "startup log does not name the allowlist — did MCP_ALLOWED_HOSTS reach the container?"
ok "guard enabled for ${ROUTE_HOST}"

code="$(mcp_post "$ROUTE_HOST" "$INIT")"
[ "$code" = "200" ] || fail "allowed Host ${ROUTE_HOST} got $code (want 200) — allowlist too tight"
ok "allowed Host -> 200"

code="$(mcp_post "$FOREIGN_HOST" "$INIT")"
[ "$code" = "421" ] || fail "foreign Host ${FOREIGN_HOST} got $code (want 421) — guard not enforcing"
code="$(mcp_modern "$FOREIGN_HOST" tools/list '{}')"
[ "$code" = "421" ] || fail "2026-07-28 request from foreign Host got $code (want 421)"
ok "foreign Host -> 421 (both protocol eras)"

# The guard only covers /mcp, so a healthy healthz says nothing about tools.
code="$(curl -sS -o /dev/null -w '%{http_code}' -H "Host: ${FOREIGN_HOST}" "http://127.0.0.1:${PORT}/healthz")"
[ "$code" = "200" ] || fail "/healthz returned $code (want 200) — the liveness probe must stay open"
ok "/healthz stays 200 even for a rejected Host (why healthz alone proves nothing)"

echo "==> Phase 4: Pomerium identity gate"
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
code="$(mcp_modern "$ROUTE_HOST" tools/list '{}')"
[ "$code" = "401" ] || fail "2026-07-28 request with no assertion got $code (want 401)"
ok "no assertion -> 401 (both protocol eras)"
code="$(mcp_post "$ROUTE_HOST" "$INIT" -H 'X-Pomerium-Assertion: not.a.jwt')"
[ "$code" = "401" ] || fail "bogus assertion got $code (want 401)"
ok "bogus assertion -> 401"
docker logs "$CONTAINER" 2>&1 | grep -q 'not.a.jwt' && fail "the assertion value was logged"
ok "rejected assertion not logged"
code="$(curl -sS -o /dev/null -w '%{http_code}' "http://127.0.0.1:${PORT}/healthz")"
[ "$code" = "200" ] || fail "/healthz returned $code behind the gate (want 200)"
ok "/healthz stays open behind the gate"

echo "==> Phase 5: writes are opt-in"
start_container -e ALEXA_MCP_ALLOW_WRITE=1
wait_for_log 'write=ON' || fail "ALEXA_MCP_ALLOW_WRITE=1 did not turn writes on"
code="$(mcp_post "$ROUTE_HOST" "$LIST")"
[ "$code" = "200" ] || fail "tools/list returned $code (want 200)"
assert_tools "$WRITE_TOOLS"
sse_data | jq -e '.result.tools[] | select(.name == "alexa_create_routine") | .inputSchema.properties.triggerUtterances.type == "array"' >/dev/null \
  || fail "alexa_create_routine does not take triggerUtterances"
ok "write tools listed; create takes triggerUtterances"
code="$(mcp_modern "$ROUTE_HOST" tools/call '{"name":"alexa_delete_routine","arguments":{"automationId":"smoke-test"}}')"
sse_data | jq -e '(.error.message // (.result | select(.isError == true) | .content[0].text) // "") | test("confirm"; "i")' >/dev/null \
  || fail "a write call without confirm:true was not refused: $(cat "$WORK/b")"
sse_data | grep -q '/data/alexa.json' && fail "a write call without confirm:true reached the tool"
ok "write call without confirm:true refused before the tool runs"

echo "==> Phase 6: non-root, writable empty /data"
docker run --rm --entrypoint sh "$IMAGE" -c '
  [ "$(id -u)" != 0 ] || { echo "runs as root"; exit 1; }
  [ -z "$(ls -A /data)" ] || { echo "/data is not empty in the image"; exit 1; }
  touch /data/.probe || { echo "/data not writable"; exit 1; }
  echo "  ok: uid $(id -u), /data empty and writable"
' || fail "runtime user / data volume check failed"

echo "PASS: smoke test green against ${IMAGE}"
