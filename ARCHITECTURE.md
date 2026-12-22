# Architecture & implementation notes

Technical notes for `alexa-mcp`, verified against `alexa-remote2@8.1.1` (with `alexa-cookie2@5.0.7`). Useful if you want to
extend it or understand the non-obvious bits of Amazon's internal Alexa API.

## Stack

- **Docker only.** The image (`node:22-slim`, non-root, token on the `/data` volume) is the one
  supported way to run it; `docker-compose.yml` runs the server, and the one-time login is a
  separate `docker run --rm -it` of the same image (so the login is not part of the stack).
- **TypeScript / Node ≥ 20.** Compiled with `tsc` to `dist/` inside the image build, run on plain
  Node — no bundler, no `tsx`. (Node can strip types natively, but it does not rewrite `.js`
  import specifiers to `.ts`, so the compiled-output path is used.) Development: `npm ci` then
  `npm test` (builds and runs `node --test`; CI does the same on Node 20/22/24).
- **MCP:** TypeScript SDK 2.x — `@modelcontextprotocol/server` (`McpServer` + `registerTool`,
  `createMcpHandler`) and `@modelcontextprotocol/node` (`toNodeHandler`). Serves
  protocol 2026-07-28 and the 2025 revisions. Tool input schemas are `z.object({...})` (zod ≥ 4.2;
  the 2.x SDK takes Standard Schema objects, and raw shapes are deprecated).
- **Alexa client:** `alexa-remote2`, which bundles `alexa-cookie2` internally —
  `AlexaRemote.init()` drives the whole cookie/proxy/refresh lifecycle. You do not call
  `alexa-cookie2` directly.

## Authentication flow

The server never starts a login proxy itself — it only ever loads a persisted token. Logging in
is a separate one-time step in its own short-lived container
(`docker run --rm -it -v alexa-mcp-data:/data -p <host LAN IP>:3456:3456 -e ALEXA_MCP_PROXY_IP=<host LAN IP>
ghcr.io/jb09/alexa-mcp:latest node dist/auth-cli.js`; the exact text is `LOGIN_COMMAND` in `src/alexa.ts`,
which every re-login message quotes).

### Proxy login (one-time)

`alexa-remote2` starts a local HTTP proxy that serves Amazon's real login page. After the user
logs in (including app-based 2FA), the library captures the session cookie + `refreshToken`.

Non-obvious behaviors verified in the source:

1. **There is no `'ready'` event.** The library emits only `'cookie'` and `'command'`. Success
   is signalled by the `init` callback firing **without an error**.
2. **The proxy login surfaces as a "double callback".** `alexa-cookie2` calls the same `init`
   callback **twice**: first with an *error* — `Please open http://<ip>:<port>/ …` — the moment
   the proxy starts listening, then **again** with the real result after the user logs in. The
   first "error" must be treated as a *waiting* signal, not a failure — otherwise the process
   exits and kills the proxy before the user can open the URL.
3. **The `init` callback re-fires on every token refresh** (default every 4 days), re-invoking
   the same callback. Guard against resolving your promise more than once.
4. **`proxyOwnIp` must byte-match the URL opened in the browser** (default `127.0.0.1`), or
   Amazon serves a dead-end "use the app" page.
5. **The login registers a device named after `deviceAppName`.** Amazon shows it as
   "<first name>'s <deviceAppName>"; alexa-cookie2's default is `ioBroker Alexa2`. We pass
   `ALEXA_MCP_DEVICE_NAME` (default `alexa-mcp`) for a new login, but the name stored in the
   token's `deviceAppName` once one exists (`registrationName()`), because the refresh calls
   send it as `app_name` and should match the registration. A re-login that starts from a
   refused token keeps it too, as alexa-cookie2 registers the stored `deviceSerial` again
   (whether Amazon then shows one entry or two is not verified).

### Staying logged in

Two layers, both in the library: every `ALEXA_MCP_REFRESH_MS` (4 days) the `init` re-runs and
exchanges the `refreshToken` for fresh cookies (`/auth/token`, `/ap/exchangetoken/cookies`), and
`httpsGet` re-checks authentication at most every 30 minutes and re-runs `init` if it fails.
Neither can redo the full email + password + 2FA login (alexa-cookie2 supports only the proxy
login), and the server stores neither password nor 2FA key. When the refresh token itself is
refused, tool calls fail with `Cookie invalid, Renew unsuccessful` / `401 Unauthorized`;
`needsRelogin()` recognizes those and the tool error tells the user to run the login again.

A refused refresh token also makes alexa-cookie2 fall back to its proxy login, which starts a
listener on `ALEXA_MCP_PROXY_PORT` in whatever process asked. In the server nobody can reach it,
so `stopClient()` (`stop()` + `stopProxyServer()`) runs on every client that is abandoned.

The shared client lives in `src/session.ts`. On any re-login error it is dropped (`resetAlexa()`),
so the next call reads the token file again and a login done in the login container takes effect
without a restart. In HTTP mode `src/watchdog.ts` probes `/api/customer-status` through
`httpsGet(false, …)` (the path the tools use, including the library's own renewal) every
`ALEXA_MCP_LOGIN_CHECK_MS`. On the first re-login error it logs `LOG IN AGAIN` and POSTs to
`ALEXA_MCP_ALERT_WEBHOOK`; on recovery it POSTs `login-ok`. While logged out it only stats the token
file every 30 s (no Amazon traffic) and probes as soon as the file changes. Errors that do not
mean a logout (network, 5xx) never change the state. Because alexa-remote2 answers ANY failed
refresh (Amazon unreachable included) by falling back to the proxy login, a re-login error alerts
only if `https://api.amazon.com/` answers at all and the error is still there on a second check
10 minutes later; a missing token file alerts at once.

The shared client also survives a reset that lands while it is still logging in: the stale
client is stopped when it becomes ready and its callers get the fresh one (`createClientCache`).

### Compared with Home Assistant's Alexa Media Player (alexapy 1.40.1)

Checked against alexapy's source, December 2026. Same device login and the same token calls:
`/auth/register` with device type `A2IVLV5VM2W81` and the name "<first name>'s <app name>"
(AMP's is `Alexa Media Player`), `/auth/token` with `source_token_type=refresh_token`, and
`/ap/exchangetoken/cookies`. Differences:

| | Alexa Media Player | alexa-mcp |
|---|---|---|
| Refresh | Access token when it expires (about hourly while in use) | Every 4 days, and at start if the token is over 24 h old |
| Login check | `/api/users/me`, then `/api/bootstrap`, matched to the account | `/api/customer-status` (alexa-remote2's own check) |
| Refused refresh | Retries later; with stored email, password and TOTP key, logs in again unattended; otherwise HA's re-auth flow | Token file kept and retried on the next call; alert after the outage check and a 10 min re-check |
| Credentials stored | Email, password, TOTP key | Only the registration (refresh token, cookies) |

AMP's frequent re-logins of February 2025 came from alexapy deleting its cookies when a poll
got a login page back; nothing here deletes the token on an error.

### Token persistence

The full `formerRegistrationData` object is persisted verbatim (field-agnostic) to
`/data/alexa.json` (`ALEXA_MCP_AUTH_PATH`):

```
{ macDms{device_private_key, adp_token}, localCookie, frc, "map-md", deviceId,
  deviceSerial, refreshToken, tokenDate, amazonPage, csrf, deviceAppName, dataVersion }
```

Persisting only the cookie string would register a **new device** on every login (device-list
pollution + push lockouts), so the whole object is stored and reloaded as `cookie` /
`formerRegistrationData`. The `'cookie'` event fires on first login, on every refresh and on
every start (the library re-announces the stored token). `saveAuth()` skips a write that would not
change the file and otherwise writes a temp file and renames it, so a container stopped mid-write,
or the server reading while the login container writes, never sees half a token. Nothing in the
server or the libraries ever deletes the file.

## Endpoint reference

| Purpose | Method + path | Library method |
|---|---|---|
| Devices | `GET /api/devices-v2/device?cached=true` | `getDevices` |
| Routines | `GET /api/behaviors/v2/automations?limit=` | `getAutomationRoutines(limit)` |
| Execute routine | `POST /api/behaviors/preview` | `executeAutomationRoutine(serial, routineObj)` |
| Smart-home entities / scenes (category in `providerData.categoryType`) | `GET /api/behaviors/entities?skillId=amzn1.ask.1p.smarthome` | `getSmarthomeEntities` |
| Smart-home devices | `GET /api/phoenix` (nested) | `getSmarthomeDevices` |
| Delete smart-home device | `DELETE /api/phoenix/appliance/{id}` | `deleteSmarthomeDevice` |
| Activity history | `GET …/alexa-privacy/apd/rvh/customer-history-records-v2` | `getCustomerHistoryRecords` |

Notes:

- **`executeAutomationRoutine` takes the whole routine object** (not an id) and replays its
  `.sequence` as a `PREVIEW` behavior on a target Echo — so a valid device serial is required.
- **`getActivities`/`getHistory` were removed in `alexa-remote2` v8** → use
  `getCustomerHistoryRecords`.

### Routine write API — create / update / delete (reverse-engineered)

No open-source library implements these; they were recovered by decompiling the Alexa Android
app (routines live in a React Native **Hermes bytecode** bundle, disassembled with `hermes-dec`).
**Note the path is the non-`v2` `/api/behaviors/automations`** — the `v2` path is GET-only (POST
to it returns 404).

| Op | Method + path |
|---|---|
| Create | `POST /api/behaviors/automations` |
| Update | `PUT /api/behaviors/automations/{behaviorId}` |
| Delete | `DELETE /api/behaviors/automations/{behaviorId}` |
| Get one | `GET /api/behaviors/automations/{automationId}` |
| Validate an action payload | `POST /api/behaviors/operation/validate` |

`behaviorId` == `automationId`. Header `Routines-Version: <client-version>` is attached to writes
(plus `Content-Type: application/json; charset=utf-8` — without the charset, non-ASCII text such as
`"que horas são"` is stored as Latin-1 mojibake, `"que horas sÃ£o"`).

**The write body is NOT the read object.** It is a flat object whose sub-fields are **JSON
strings** with different key names (from the app's `Automation.serialize()`):

```jsonc
{
  "name": "…",
  "status": "ENABLED",              // | DISABLED
  "triggerJson":     "<JSON string of trigger.serialize()>",
  "triggerJsonList": ["<JSON string>", …],
  "sequenceJson":    "<JSON string of sequence.serialize()>"
  // optional (all stringified): conditionJson, tags, presentationDataList, personId, experience, groupId, identifiers
  // CREATE: omit behaviorId (server assigns amzn1.alexa.automation.<uuid>)
  // UPDATE: include behaviorId (also in the path)
}
```

#### Voice-person trigger format

Read-only MCP inspection on **amazon.de / de-DE, 2026-12-22** compared a
person-bound voice routine with an unbound voice routine:

- Bound `CustomUtterance.payload.person`: `{"id":"fake-person-a"}` (fictional ID).
- Unbound comparison: `payload.person` was absent. The existing create API uses
  `null`, which remains the default; no new unbound encoding is introduced.
- Bound read-side top-level `person` was an object with `@type`, `id`, and nullable
  `firstName`, `lastName`, `givenName`, `personType`; the unbound routine had `person: null`.
  The top-level person ID matched the trigger person ID. Neither read object contained `personId`.

The `personId` entry in the optional write-body fields above comes from the earlier
serializer documentation, **not** from a verified voice-person write. This change
writes only the observed trigger payload structure; it does not infer a top-level
write field from the read object. Listing people: the Alexa app's routine "who" picker sends the GraphQL query
`NodeJSBehaviorsReactNative_listProfiles` as `POST /api/profile/graphql` (found in the app's
Hermes bundle). Its `account.profiles[].personId` is the `amzn1.actor.person.did.*` ID voice
triggers store; `alexa_list_persons` returns it with name, `profileType` and voice enrollment.
(`/alexa-privacy/apd/rvh/persons-in-household` and voice history use the different
`amzn1.actor.person.oid.*` form, which routines do not store.)

Live round-trip (amazon.de, 2026-12-22): a routine created with only the trigger
`person: {id}` read back with that ID in its trigger, and Amazon filled the read-side
top-level `person` itself shortly afterwards, so no top-level `personId` is sent. The Alexa
app showed the right person and the voice test triggered the routine. No other region was
inspected.

Tool parameter `triggerPersonId` is optional and nullable. Create maps a string to
`payload.person = {id}` and omission/null to `null`. Update preserves the complete
existing person object when omitted, even when rebuilding phrases; explicit null
clears it, and a string replaces it. Person-only updates patch existing voice
payloads without rebuilding their phrases. Distinct bindings (including null vs
bound), malformed stored person payloads, and person/schedule combinations fail
closed when changing triggers/person. Untouched triggers keep their stored payloads.
`alexa_list_routines.triggerPersons` exposes `{triggerIndex, personId}` per voice
trigger, retaining associations rather than guessing one person for a mixed routine.

The existing `dryRun`, `confirm:true`, and `ALEXA_MCP_ALLOW_WRITE=1` gates remain.
Offline tests use fictional IDs; never commit raw account responses or credentials.

- `trigger.serialize()` → `{"@type":"com.amazon.alexa.behaviors.model.Trigger","id":null,"skillId","type","payload"}`
  where **`payload` is itself a JSON STRING** (double-encoded). For a CustomUtterance trigger the
  decoded payload is `{"@type":"…CustomUtteranceTriggerPayload","locale","marketplaceId","utterance","utterances","customerId","person"}`.
- **Several phrases for one routine** are sent as ONE CustomUtterance trigger whose `utterances`
  array holds every phrase (primary phrase first, and also in `utterance`), with a one-entry
  `triggerJsonList`. That matches the shape Amazon's documented Automation API uses for a voice
  trigger (`payload.utterances`: "list of triggering utterances, in order of preference").
  **Unverified live** for routines made in the Alexa app: before enabling writes, read a
  multi-phrase routine with `alexa_get_routine` and confirm its phrases are in one trigger's
  `utterances` (not split into several triggers). Reads (`routinePhrases`, the `phrases` field of
  `alexa_list_routines`) and rebuild-based writes (update without a trigger, rename,
  enable/disable) handle both forms: they re-send every stored trigger unchanged.
- `sequence.serialize()` → `{"@type":"…Sequence","startNode": <node>}`; 1 action → `startNode` is
  the action node directly, ≥2 → `{"@type":"…SerialNode","nodesToExecute":[…]}`, 0 → a NOOP node.
- action node → `{"@type":"…OpaquePayloadOperationNode","type","skillId","operationPayload": <OBJECT, not stringified>,"context":null}`.
  `presentationDataList` is optional (only when requiresInput/warning/benefit set).
- The `operationPayload` must be **server-normalized** — post the action to
  `/api/behaviors/operation/validate` and embed the returned `operationPayload` object.

**Status: VERIFIED end-to-end** (create → update → delete round-trip succeeded live, 2026-07-14).
The two bugs that made hand-built bodies fail with `200 {"message":"Input failed to validate."}`:
(1) the trigger `payload` must be a **JSON string** (double-encoded), not an object; (2) the node
`operationPayload` must be the **validate-normalized** object, not a hand-made one.

Rejections never come as an HTTP error: any refused write answers `200 {"message":"…"}`
(`Input failed to validate.`, `Object not found.` for an unknown `behaviorId`), so
`writeRoutine` throws whenever the response has a `message` and no `automationId`.

Schedule triggers: the app stores "every day" as `RRULE:FREQ=WEEKLY;INTERVAL=1;BYDAY=SU,MO,TU,WE,TH,FR,SA`;
`RRULE:FREQ=DAILY;INTERVAL=1` is rejected with `Input failed to validate.` (verified live on
amazon.com.br, 2026-10-09), so a schedule without days is sent as the seven-day weekly rule.

Working recipe:
```
// A) normalize the action payload
POST /api/behaviors/operation/validate
  { "type":"Alexa.TextCommand",
    "operationPayload":"{\"deviceType\":\"…\",\"deviceSerialNumber\":\"…\",\"locale\":\"en-US\",\"customerId\":\"…\",\"text\":\"…\"}" }
  → 200 { "result":"VALID", "operationPayload": <NORMALIZED OBJECT> }
  (deviceType/deviceSerialNumber: the Echo the command runs on. The tools take it from the
  action's `device`, else ALEXA_MCP_DEFAULT_DEVICE, else — for a routine whose triggers are all
  voice phrases — the placeholders ALEXA_CURRENT_DSN / ALEXA_CURRENT_DEVICE_TYPE ("the device
  you speak to" in the app; /operation/validate accepts them, verified 2026-12-12), else the
  first online Echo — the first Echo in getDevices' list can be offline. alexa-remote2's
  sendSequenceCommand swaps the placeholders for the target Echo when a routine is run by API.)

// B) create (behaviorId omitted; include it + PUT for update)
POST /api/behaviors/automations
  { "name":"…", "status":"ENABLED",
    "triggerJson":     <stringify of {"@type":"…Trigger","id":null,"skillId":null,"type":"CustomUtterance","payload": <stringify of the CustomUtteranceTriggerPayload>}>,
    "triggerJsonList": [ <same string> ],
    "sequenceJson":    <stringify of {"@type":"…Sequence","startNode":{"@type":"…OpaquePayloadOperationNode","type":"Alexa.TextCommand","skillId":"amzn1.ask.1p.tellalexa","operationPayload": <NORMALIZED OBJECT>,"context":null}}> }
  → 200, returns the created Automation with a server-assigned automationId.
```
Header `Routines-Version` is sent but is not the blocker. create/update/delete are REST as above.

### Enable / disable a routine

There is no status-only endpoint. The GraphQL/nexus path (`/nexus/v1/graphql` — introspection is
**enabled**, so the full schema is queryable) has `enableAutomation`/`disableAutomation`/
`batchUpdateAutomations` mutations, but they **reject `automationType: ROUTINE`**
("not supported for automation type: ROUTINE") — those are for scenes/adaptive-lighting, and
routines aren't `ScriptedAutomation` objects there. So enable/disable a routine = **REST PUT the
full routine body with `status` flipped** (`ENABLED`/`DISABLED`), exactly like an update. Verified
live. `alexa_set_routine_enabled` rebuilds the body from the routine's current state
(re-encoding triggers, re-validating each action) and PUTs it.

### The `applianceId` URL-encoding requirement (important)

Smart-home `applianceId`s from a skill look like:

```
SKILL_<base64-skillId>_switch#<object-id>
```

They contain `#`, `=`, `+`, and sometimes `/`. `deleteSmarthomeDevice` interpolates the id
**raw** into the URL path, so the `#` truncates the path as a fragment — the DELETE then returns
`{"success":true}` but **deletes nothing** (a silent no-op). This server calls the endpoint with
`encodeURIComponent(applianceId)` to make deletion actually take effect. A `DELETE` that returns
an empty body is success, not an error.

## Where Alexa smart-home devices come from

Devices in Alexa's smart-home list carry a `manufacturerName` and an `applianceId` prefix that
reveal their source:

- **`SKILL_…`** — provided by a smart-home skill (e.g. a self-hosted "Home Assistant" skill, or
  vendor skills like Hue/tado/…). Removing a device from the skill's exposure filter does **not**
  remove it from Alexa; it lingers as an orphan until deleted here (or the skill re-advertises it
  on discovery).
- **`AAA_…`** — Matter devices (e.g. via a Matter bridge). Alexa can create **one entry per Echo
  hub that acts as a Matter controller** for the same endpoint (distinguishable by the
  `connectedVia` field) — this is an Alexa-side duplication, not a bridge fault. Deleting the
  redundant copies (keeping one) works and holds, but re-commissioning the bridge can bring them
  back.

Cross-reference the smart-home list against your source-of-truth (e.g. what your skill/bridge
currently exposes) to find orphans; the entity id is available in the device's
`friendlyDescription` for skill devices.

## Project layout

```
src/
  index.ts     # tool registry, write-gating, createServer(); entrypoint of the image
  run.ts       # startup: HTTP app, Pomerium gate, login watch, shutdown
  http.ts      # stateless Streamable HTTP, Host/Origin guard
  pomerium.ts  # Pomerium identity assertion check
  routines.ts  # routine read/write bodies, triggers, multi-phrase handling
  alexa.ts     # alexa-remote2 init: proxy/reload, single-resolve guard, cookie -> persist
  session.ts   # the one shared client, login probe, Amazon reachability
  watchdog.ts  # login watch and re-login alerts
  store.ts     # field-agnostic token persistence (/data/alexa.json, 0600, atomic)
  auth-cli.ts  # the one-time login (docker run): interactive proxy login + device-list check
```

## Transport

`src/index.ts` still holds every tool; `createServer()` returns a fresh `McpServer` with all of
them registered (the `server.registerTool(...)` calls are recorded once at import and replayed, so
the tool code keeps upstream's shape and upstream changes merge). When `index.ts` is the process
entrypoint it calls `run()` (`src/run.ts`), which starts the HTTP server; importing it (tests)
only gets `createServer()`. There is one transport (there was a stdio one for local `node`
installs; it went with them):

- **HTTP** (`src/http.ts`): `createMcpHandler(createServer)` behind
  `toNodeHandler`, stateless. A 2026-07-28 request carries its protocol version, client info and
  capabilities in `params._meta` plus matching `MCP-Protocol-Version` / `Mcp-Method` / `Mcp-Name`
  headers (400 / `-32020` on a mismatch), and needs no `initialize`. A 2025-era request is served
  the old stateless way (fresh transport, no session id). Either way the SDK builds a fresh
  `McpServer` per request, and they all share the module-level alexa-remote2 client, so there is
  one Amazon session and one token-refresh timer however many requests (or `Mcp-Session-Id`s)
  arrive. `GET`/`DELETE /mcp` are 405 and a non-JSON POST is 415 (both from the SDK).
  `tools/list` carries a `public` cache hint on 2026-07-28 (`TOOLS_LIST_TTL_MS`, default 1 h):
  the catalog depends only on `ALEXA_MCP_ALLOW_WRITE`, which is read once at start.
  `createMcpHandler` validates no Host, Origin or token, so in front of it: an optional
  Host/Origin allowlist (421/403) and an optional check of Pomerium's identity assertion JWT
  (`src/pomerium.ts`, ES256 via `jose`, 401). The server never reads `Authorization`; Pomerium's
  MCP mode owns it.

Library logging: alexa-remote2 logs the whole stored registration and alexa-cookie2 logs cookie
values, so `initAlexa` only ever hands them a logger wrapped in `redactingLogger` (`src/util.ts`),
which drops any line that could carry a credential.
