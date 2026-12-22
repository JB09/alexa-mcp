# alexa-mcp

[![CI](https://github.com/JB09/alexa-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/JB09/alexa-mcp/actions/workflows/ci.yml)

**Alexa voice routines for Home Assistant, managed by an AI assistant.** An
[MCP](https://modelcontextprotocol.io) server that lets an AI assistant (Claude Code, Claude
Desktop, …) create and maintain the routines in your Amazon Alexa account. The use it is built
for: dozens of routines, each with several voice phrases, each running one Home Assistant script.

It talks to Amazon's internal Alexa cloud API via
[`alexa-remote2`](https://github.com/Apollon77/alexa-remote).

> ### ⚠️ Disclaimer
> This project is **not affiliated with, endorsed by, or supported by Amazon.** There is **no
> official public API** for managing Alexa routines or smart-home devices — this tool uses the
> same **undocumented, reverse-engineered** endpoints the Alexa app uses, and may break at any
> time when Amazon changes them. Using it may violate Amazon's Terms of Service. **Use at your
> own risk**, against your own account only. The **login** happens on Amazon's real sign-in page
> (including 2FA); your credentials go only to Amazon — the local proxy only captures the
> resulting session token afterwards.

## How it fits together

Alexa can't run a Home Assistant script directly, but it sees each script you expose to it as a
**scene**. So every routine has the same shape:

1. **A Home Assistant script, exposed to Alexa.** Add it to `include_entities` under
   `alexa: smart_home:` in `configuration.yaml`, give it a name no other Alexa device uses
   (`entity_config` → `name`), restart Home Assistant and say "Alexa, discover devices". It then
   shows up in `alexa_list_scenes` with `type: "SCENE"`.
2. **An Alexa routine.** Several phrases, one action: the text command `turn on <scene name>`. A
   voice routine runs it on the Echo you spoke to. `alexa_list_routines` shows which phrases are
   already taken. If Alexa misreads the scene name and the script doesn't answer on the Echo that
   was asked, the routine can activate the scene directly instead (see the guide below).
3. **A spoken answer, if the script has one.** With
   [Alexa Media Player](https://github.com/alandtse/alexa_media_player), the script calls
   `alexa_media.update_last_called`, waits until it reports an Echo spoken to in the last few
   seconds, then answers there with `notify.alexa_media_last_called`.

For example, "is the washer done", "is the dryer done" and "is the laundry done", with their
variants, can all run the scene *Laundry Status*: a script that reads the washer and dryer sensors
and speaks the result on the Echo that was asked.

[docs/home-assistant-routines.md](./docs/home-assistant-routines.md) has the details: choosing
the routine's action, scene names Alexa misreads, answering on the Echo that was asked, telling
phrases apart in one script, measured timings, and testing from an MCP client. Claude gets it from the server itself: when a client connects, the server sends a short
version of these rules (MCP `instructions`) with a pointer to the read-only `alexa_get_guide` tool,
which returns the whole guide. The guide is only loaded when Claude asks for it, so it costs nothing
in conversations that don't build routines.

The assistant does the Alexa side with this server. It checks new phrases for conflicts, previews
each write with `dryRun`, creates and updates the routines, and runs them to test. The same server
also audits the account (routines that point at deleted devices, orphaned smart-home devices) and
handles announcements, volume and lists; see [Tools](#tools).

It is **read-only by default**. The write tools are only registered when you set
`ALEXA_MCP_ALLOW_WRITE=1`, and every one except `alexa_trigger_routine` also needs
`confirm: true` on each call.

## Requirements

- **Docker with Compose** on the machine that runs it (the Docker host). Docker is the only
  supported setup; the image is `ghcr.io/jb09/alexa-mcp`.
- **[Pomerium in MCP mode](https://www.pomerium.com/docs/capabilities/mcp)** in front of it, on a
  Docker network the container can join. The server has no authentication of its own.
- An Amazon account with **app-based 2FA** (SMS/email OTP no longer works with Amazon's login).
- For the one-time login: a browser on your home network, on a device **without** the Alexa app
  installed (otherwise Amazon deep-links into the app instead of finishing the web login).

Everything defaults to a **US account**: amazon.com, `en-US`, and the `America/New_York` time zone
for scheduled routines. Set `ALEXA_MCP_TIMEZONE` to your own US time zone, and see
*Configuration* for other countries.

## Running it with Docker

The container serves the tools over **stateless** Streamable HTTP at `/mcp`, with an
unauthenticated `/healthz` liveness route. It speaks MCP **2026-07-28** (no `initialize`, no
session, per-request metadata) and the 2025 revisions (`initialize`, then calls) on the same
endpoint, through MCP TypeScript SDK 2.x. No session is issued or checked, so a client that sends
a new `Mcp-Session-Id` on every request (claude.ai's connector does) works, and every request
shares **one** long-lived Alexa session, so token refreshes never race.

### ⚠️ This server MUST be gated by an authorization service

**It implements no authentication of its own, by design.** Anyone who can reach `/mcp` can read
your routines (and, with writes on, change them). **Do not expose it directly or bind it to a
public port.** It must sit behind an identity-aware proxy — **[Pomerium in MCP
mode](https://www.pomerium.com/docs/capabilities/mcp)** — that authenticates and authorizes every
request. Pomerium's MCP mode owns the `Authorization` header; the server never reads it.

```
edge tunnel → reverse proxy (TLS) → Pomerium (SSO + allowlist to a single identity) → alexa-mcp
                                                                                    (internal network only)
```

`docker-compose.yml` publishes **no host port** for the server and attaches it only to the
proxy's Docker network (`PROXY_NETWORK`, default `pomerium`). Defense in depth on top of that:
writes are off unless `ALEXA_MCP_ALLOW_WRITE=1` and each write needs `confirm: true`;
`REQUIRE_POMERIUM_IDENTITY=true` makes the app **verify Pomerium's identity assertion** (ES256
signature against Pomerium's JWKS, expiry, audience) on every `/mcp` request, which blocks
anything else on the shared network from reaching it directly; and `MCP_ALLOWED_HOSTS` adds a
DNS-rebinding guard. These are the same variables and behaviour as the other `ghcr.io/jb09/*` MCP
servers.

### Deploy

From a copy of this repository (only `docker-compose.yml` and `.env.example` are needed):

```bash
cp .env.example .env          # US defaults; writes off
docker compose up -d          # pulls the image; needs the external `pomerium` network to exist
```

### One-time login

The login is a separate, one-off container, not part of the compose stack, so it works the same
under Compose and Portainer. Run it on the Docker host once the stack is up; it writes the token
into the `alexa-mcp-data` volume:

```bash
docker run --rm -it -v alexa-mcp-data:/data -p <host-lan-ip>:3456:3456 \
  -e ALEXA_MCP_PROXY_IP=<host-lan-ip> ghcr.io/jb09/alexa-mcp:latest node dist/auth-cli.js
```

Open `http://<host-lan-ip>:3456/` in a browser on a machine **without** the Alexa app installed
and sign in (Amazon requires app-based 2FA). Port 3456 is published on that LAN address only by
this container, which removes itself when the login finishes. The running server picks the token
up by itself (within 30 seconds, or on the next tool call) and refreshes it in the volume every 4
days. Add `-e ALEXA_MCP_AMAZON_PAGE=…` (and `-e ALEXA_MCP_PROXY_LANGUAGE=…`) for an account
outside the US. The command needs the volume to be named `alexa-mcp-data`, as the compose file
names it.

Amazon lists the login as a device named "&lt;your first name&gt;'s alexa-mcp" under *Manage Your
Content and Devices* (add `-e ALEXA_MCP_DEVICE_NAME=<name>` to the first login to change it). The login
keeps that name for good, also when you log in again after Amazon refuses it (a re-login registers
the same device again). To rename it later, start over with the server stopped (a running server
would write its old token back at the next renewal):

```bash
docker stop alexa-mcp
docker run --rm -v alexa-mcp-data:/data ghcr.io/jb09/alexa-mcp:latest rm /data/alexa.json   # delete the token
docker run --rm -it -v alexa-mcp-data:/data -p <host-lan-ip>:3456:3456 \
  -e ALEXA_MCP_PROXY_IP=<host-lan-ip> -e ALEXA_MCP_DEVICE_NAME=<new name> \
  ghcr.io/jb09/alexa-mcp:latest node dist/auth-cli.js
docker start alexa-mcp
```

and remove the old entry in your Amazon account.

**How long it lasts.** Unlike Home Assistant's Alexa Media Player, this server never stores your
password or 2-step verification key, so it cannot redo the full login on its own. It does not need
to for routine expiry: the login library renews the session cookies from the stored refresh
token every 4 days, and again whenever an authentication check fails. You log in again only when
Amazon stops accepting that refresh token: after a password change, "sign out of all devices", or
removing the device in your Amazon account, or when Amazon changes its login API (then pull the
new image first; for example, Amazon broke refresh and login in June 2026 and `alexa-cookie2`
5.0.4 fixed it). Tool calls then fail with a message that says to log in again, and the login
watch alerts you (see *Getting told to log in again*).

**Where you log in from.** Run the command on the Docker host; over SSH is fine, it needs no screen.
Open the page from any computer on your home network that does not have the Alexa app (a phone with
the app tends to hand the login over to the app). Away from home you need a VPN into that network:
the login page cannot go through Pomerium, because the login library builds its URLs as
`http://<ALEXA_MCP_PROXY_IP>:3456/`.

**"Can't establish a secure connection" after entering the email.** Amazon's sign-in page tells
the browser to switch to HTTPS, and the login page only speaks HTTP. `alexa-cookie2` 5.0.7 removes
that instruction; an older image does not. Run `docker pull ghcr.io/jb09/alexa-mcp:latest` and
start the login again.

### Getting told to log in again

The server checks every hour (`ALEXA_MCP_LOGIN_CHECK_MS`) that Amazon still accepts
the login. When it does not, the log says `LOG IN AGAIN` with the command to run, and if
`ALEXA_MCP_ALERT_WEBHOOK` is set the server POSTs this JSON to it:

```json
{ "source": "alexa-mcp", "event": "relogin-needed", "message": "Alexa MCP needs an Amazon login. ...", "time": "..." }
```

and once more with `"event": "login-ok"` when the login works again. Network errors and Amazon
outages do not count. The Alexa library reports a failed refresh the same way whatever the cause,
so before alerting the server checks that Amazon answers at all and that the login is still
refused 10 minutes later. A missing token alerts at once: the first check runs a few seconds after
start, so a fresh install alerts until you do the one-time login. Tool calls fail with the same
instructions in the meantime.

With Home Assistant, a webhook automation turns that into a phone notification:

```yaml
- alias: Alexa MCP needs an Amazon login
  triggers:
    - trigger: webhook
      webhook_id: alexa-mcp-<random string>   # treat it like a password
      allowed_methods: [POST]
      local_only: true
  actions:
    - action: notify.mobile_app_<your_phone>
      data:
        title: "Alexa MCP"
        message: "{{ trigger.json.message }}"
```

Then set `ALEXA_MCP_ALERT_WEBHOOK=http://<home-assistant-lan-ip>:8123/api/webhook/alexa-mcp-<random string>`
in `.env` and `docker compose up -d`. The server never logs that URL.

**Pomerium route** (pathless upstream so `/mcp` passes through):

```yaml
routes:
  - from: https://alexa-mcp.example.com
    to: http://alexa-mcp:8080
    name: alexa-mcp
    mcp:
      server: {}
    pass_identity_headers: true        # needed only for REQUIRE_POMERIUM_IDENTITY=true
    policy:
      - allow:
          and:
            - email:
                is: you@example.com
```

Then connect your MCP client to `https://alexa-mcp.example.com/mcp`.

**Start read-only.** Run `alexa_get_routine` on a routine you made in the Alexa app with several
phrases and confirm they sit in one trigger's `payload.utterances` array (that is how this server
writes them). Only then set `ALEXA_MCP_ALLOW_WRITE=1` in `.env` and `docker compose up -d`.

### Enabling app-layer verification

Optional — Pomerium already gates all access. Set `pass_identity_headers: true` on the route
(without it Pomerium forwards no assertion and every request gets 401; Pomerium must also have a
signing key, whose public keys it serves at `/.well-known/pomerium/jwks.json`), then in `.env`:

```bash
REQUIRE_POMERIUM_IDENTITY=true
POMERIUM_JWKS_URL=https://alexa-mcp.example.com/.well-known/pomerium/jwks.json
POMERIUM_AUDIENCE=alexa-mcp.example.com
```

With the gate on and no `POMERIUM_JWKS_URL`, the server refuses to start. Rejections are logged
with the reason (missing / expired / bad signature / wrong audience), never the token.

### DNS-rebinding guard (`MCP_ALLOWED_HOSTS`)

Off unless set (the startup log says which). **The allowlist is not your public hostname:**
Pomerium rewrites `Host` to the upstream address, so the container receives
`Host: alexa-mcp:8080`, and `MCP_ALLOWED_HOSTS=alexa-mcp.example.com` would `421` every call while
`/healthz` — outside the guard — keeps the container **healthy**. Read the `authority` field on
the `http-request` line of Pomerium's access log for a real request and allowlist that
(`MCP_ALLOWED_HOSTS=alexa-mcp:8080`), or set `preserve_host_header: true` on the route and
allowlist the public name. Matching is literal: a bare `alexa-mcp` does not match a Host with a
port; use `alexa-mcp:*`. `docker compose logs alexa-mcp | grep "Invalid Host"` is the tell.

### Smoke test, CI and updates

```bash
IMAGE=ghcr.io/jb09/alexa-mcp:latest scripts/smoke_test.sh
```

Starts the image and drives real MCP traffic over a non-localhost `Host`: 2025-era stateless
`initialize` → `tools/list` → `tools/call` (with no and with fresh session ids), the 2026-07-28
path (`server/discover` and `tools/list` with no session, the `tools/list` cache hint, `-32020`
when a standard header disagrees with the body), the guard both ways (200 / 421), the Pomerium
gate (refuses to start without a JWKS URL, 401 without a valid assertion), write tools only with
`ALEXA_MCP_ALLOW_WRITE=1`, and a non-root user with an empty, writable `/data`. No Amazon account
needed. `.github/workflows/build.yml` builds the image, runs
this against it, and only then pushes that exact image to GHCR — on push to `main`, on PRs (build
+ test only), on manual dispatch, and weekly with `no-cache`. Dependabot watches npm, the base
image and the actions. Pull rebuilds on the host with Watchtower (the compose file sets the
opt-in label) or `docker compose pull && docker compose up -d`.

## Tools

| Tool | Purpose | Writes |
|---|---|---|
| `alexa_list_devices` | Registered Echos / apps / Fire TVs | no |
| `alexa_get_guide` | The routines guide ([docs/home-assistant-routines.md](./docs/home-assistant-routines.md)), for building routines that run or answer from Home Assistant scripts. No Amazon call | no |
| `alexa_list_routines` | All routines: id, name, status, `phrases` (every voice phrase), `triggerPersons` (person IDs per voice trigger), raw triggers | no |
| `alexa_list_persons` | Household people (adults/children) with `personId`, name, type and voice-profile status — the IDs `triggerPersonId` takes | no |
| `alexa_get_routine` | One routine as raw JSON (incl. action sequence) | no |
| `alexa_list_scenes` | Smart-home entities with name, `type` and id. `type` is Amazon's category: `SCENE`, `GROUP`, `APPLIANCE` (one device) or `VIRTUALGROUP` (Amazon's automatic groups such as "Lights"). `type: "SCENE"` lists only scenes | no |
| `alexa_get_activity` | Activity history (customer-history-records) | no |
| `alexa_list_smarthome_devices` | Smart-home devices with source (skill/Matter) + entity id — find orphans | no |
| `alexa_audit_broken_references` | Find routines whose action targets a device/scene/group that no longer exists | no |
| `alexa_get_volumes` | Current speaker volume of every device | no |
| `alexa_get_do_not_disturb` | Do-Not-Disturb status per device | no |
| `alexa_query_device` | Live state of smart-home devices/groups by applianceId | no |
| `alexa_list_groups` | Smart-home groups (rooms/spaces) with members | no |
| `alexa_list_lists` | Shopping / to-do / custom lists | no |
| `alexa_get_list_items` | Items of a list by id | no |
| `alexa_get_player_info` | Now-playing / media player state of a device | no |
| `alexa_list_notifications` | Reminders / alarms / timers (id, time, label, status) | no |
| `alexa_create_routine` | Create a routine (one or more voice phrases, or a time) with one or more actions | **yes** |
| `alexa_update_routine` | Update a routine in place; only what you pass changes (omit the trigger to keep every phrase) | **yes** |
| `alexa_rename_routine` | Rename a routine, keeping triggers, phrases, actions and status | **yes** |
| `alexa_set_routine_enabled` | Enable/disable a routine by id (rebuilds + PUTs with flipped status) | **yes** |
| `alexa_trigger_routine` | Execute a routine now, on `deviceSerial` or else the default Echo (`ALEXA_MCP_DEFAULT_DEVICE`, else the first online Echo) | **yes** |
| `alexa_delete_routine` | Delete a routine + verify | **yes** |
| `alexa_delete_smarthome_device` | Delete a smart-home device (orphan cleanup) — refuses if referenced by a routine/group unless `force`, and verifies removal | **yes** |
| `alexa_speak` | Make a device speak / announce (`speak` \| `announcement` \| `ssml`) | **yes** |
| `alexa_text_command` | Run a typed command as if spoken to a device | **yes** |
| `alexa_set_volume` | Set an Echo's speaker volume (0–100) | **yes** |
| `alexa_set_do_not_disturb` | Enable/disable Do-Not-Disturb on a device | **yes** |
| `alexa_media_control` | Media transport: play/pause/next/previous/forward/rewind/shuffle/repeat | **yes** |
| `alexa_add_list_item` | Add an item to a list | **yes** |
| `alexa_update_list_item` | Edit a list item's text / mark complete | **yes** |
| `alexa_delete_list_item` | Remove a list item | **yes** |
| `alexa_create_group` | Create a smart-home group (room/space) | **yes** |
| `alexa_update_group` | Rename a group / set members (read-modify-write) | **yes** |
| `alexa_delete_group` | Delete a smart-home group (members untouched) | **yes** |
| `alexa_set_smarthome_enablement` | Enable/disable a smart-home device | **yes** |
| `alexa_create_reminder` | Create a reminder on a device | **yes** |
| `alexa_create_alarm` | Create an alarm (< 1 year out; it rings) | **yes** |
| `alexa_delete_notification` | Delete a reminder / alarm / timer by id | **yes** |

Most write tools also accept `dryRun: true` to preview the request/plan without executing.

Routine **create/update** were reverse-engineered from the Alexa app and verified end-to-end; see
[ARCHITECTURE.md](./ARCHITECTURE.md) for the exact write-API (the trigger `payload` is
double-encoded and the action `operationPayload` must be `/operation/validate`-normalized — the
tools handle both). Example create: several phrases that all run a Home Assistant script, which
Alexa sees as a scene:

```json
{ "name": "Scene - Movie Time",
  "triggerUtterances": ["movie time", "start movie night", "showtime"],
  "actions": [ { "type": "Alexa.TextCommand", "device": "Family Room",
                 "operationPayload": { "text": "turn on Movie Time" } } ],
  "confirm": true }
```

A text command runs on one Echo, stored in the routine. An action's `device` names it, by name or
serial number from `alexa_list_devices`; a name used by several devices is refused. Without
`device`:

- If `ALEXA_MCP_DEFAULT_DEVICE` is set, every routine uses that Echo.
- Otherwise a voice routine runs it on **the Echo you spoke to**, so the answer comes from the
  Echo you asked. This is the Alexa app's "the device you speak to", stored as the placeholders
  `ALEXA_CURRENT_DSN` / `ALEXA_CURRENT_DEVICE_TYPE`.
- A routine with any other trigger (a time, for example) has no Echo you spoke to, so it uses the
  first Echo that is online. Echo screens such as the Echo Show count; the Alexa app, multi-room
  groups, tablets and Fire TVs don't. That Echo can differ from one routine to the next as devices
  go on- and offline, so name one with `device`.

An update that changes the actions follows the trigger the routine will have: the one you pass,
else its current one.

`triggerUtterance` (one phrase) still works and is merged in front of `triggerUtterances`;
phrases are trimmed and duplicates dropped. All phrases go into one voice trigger's `utterances`
array (see [ARCHITECTURE.md](./ARCHITECTURE.md) — check this against a routine made in the app
before enabling writes). For HA scripts use `Alexa.TextCommand` with "turn on <scene name>" by
default. A direct scene action, `{"type": "Alexa.SmartHome.Batch", "operationPayload": {"target":
"<scene id>", "operations": [{"type": "sceneActivate"}]}}`, copies what the Alexa app stores and
skips Alexa's reading of the text; the guide says when to use it.

`alexa_update_routine` changes only what you pass. Leave out the trigger and every existing phrase
is re-sent exactly as Amazon stored it; pass `triggerUtterances` and it **replaces** all of them
(so to add a phrase, read the current `phrases` from `alexa_list_routines` and send the full
list). Leave out `actions`, `name` or `status` and they are kept — an update never re-enables a
routine you disabled.

### Voice-person binding

`alexa_create_routine` and `alexa_update_routine` accept optional
`triggerPersonId` (a non-empty string or `null`) for **voice triggers only**.
Find an existing voice-person ID with `alexa_list_routines`: each routine includes
`triggerPersons`, e.g. `[{"triggerIndex":0,"personId":"fake-person-a"}]`.
Indexes refer to its raw `triggers` array; unbound voice triggers have `personId: null`,
and routines without voice triggers have an empty list. IDs are private account data:
do not paste real ones into issues, logs, or examples.

- **Create:** omitted or `null` keeps `payload.person: null`; an ID writes
  `payload.person: {"id":"fake-person-a"}` (the example ID is fictional).
- **Update:** omitted preserves the existing person, **including when phrases change**.
  `null` removes the binding; an ID replaces it even without new phrases.
  Person-only edits keep all phrases and unrelated trigger payload fields.
- Replacing phrases or a person on triggers with different bindings (including
  bound versus unbound) is refused as ambiguous. Unchanged triggers can still be
  preserved by a name/action/status-only update.
- `triggerPersonId` with a time trigger is an error, even when `null`. Switching
  a bound voice routine to a schedule also fails rather than silently dropping
  the binding: clear it in a separate voice update first.

Read-only comparison on **amazon.de / de-DE (2026-12-22)** confirmed the trigger
format above. It also showed a top-level read-side `person` object, but no
`personId` field. Whether an additional top-level write field is required remains
unverified; none is invented here. An authenticated create `dryRun` succeeded, including
action validation, without saving a routine. Live create/update round-trips and recognition
of the selected speaker have **not** been tested. See [ARCHITECTURE.md](./ARCHITECTURE.md).
`dryRun` still validates actions but does not save a routine; it can contain private
IDs, so redact previews before sharing them.

Write tools are only registered when `ALEXA_MCP_ALLOW_WRITE=1`, and each destructive call also
requires an explicit `confirm: true` argument.

## Configuration (environment variables)

Set the server's variables in `.env`; `docker-compose.yml` passes them to the container. The
one-time login does not read `.env`: the variables marked *(login)* go on the login command as
`-e` flags. The defaults are for a US account. For another country set the login domain,
language, marketplace and time zone together, for example the UK:

```bash
# .env (server)
ALEXA_MCP_AMAZON_PAGE=amazon.co.uk
ALEXA_MCP_ACCEPT_LANGUAGE=en-GB
ALEXA_MCP_MARKETPLACE_ID=A1F83G8C2ARO7P
ALEXA_MCP_TIMEZONE=Europe/London
```

and add `-e ALEXA_MCP_AMAZON_PAGE=amazon.co.uk -e ALEXA_MCP_PROXY_LANGUAGE=en_GB` to the login command.

| Variable | Default | Purpose |
|---|---|---|
| `ALEXA_MCP_AMAZON_PAGE` | `amazon.com` | Amazon region (e.g. `amazon.ca`, `amazon.co.uk`). Server and *(login)* |
| `ALEXA_MCP_ACCEPT_LANGUAGE` | `en-US` | Accept-Language header; its first tag is the locale of created/updated routines |
| `ALEXA_MCP_PROXY_LANGUAGE` | `en_US` | *(login)* Language of the Amazon login page (e.g. `es_US`) |
| `ALEXA_MCP_MARKETPLACE_ID` | `ATVPDKIKX0DER` (US) | Marketplace of voice triggers (e.g. `A2EUQ1WTGCTBG2` for amazon.ca) |
| `ALEXA_MCP_TIMEZONE` | `America/New_York` | Default time zone of scheduled routines (e.g. `America/Chicago`, `America/Denver`, `America/Los_Angeles`) |
| `ALEXA_MCP_DEFAULT_DEVICE` | – (voice routines: the Echo you spoke to; others: the first online Echo) | Echo, by name or serial number, that runs a routine's text command when the action names none, for every routine, and that `alexa_trigger_routine` uses without `deviceSerial`. A name no device has, or several devices share, fails the write |
| `ALEXA_MCP_PROXY_IP` | – (required) | *(login)* The Docker host's LAN IP; the login page is `http://<this>:3456/` |
| `ALEXA_MCP_PROXY_PORT` | `3456` | *(login)* Port of the login page inside the container; keep it matching the `-p` mapping |
| `ALEXA_MCP_PROXY_BIND` | `0.0.0.0` | Address the login page listens on inside the container. Keep the default for the login command so `-p` reaches it; `docker-compose.yml` sets `127.0.0.1` so a login page the server starts itself (if a stored token stops refreshing) stays on loopback |
| `ALEXA_MCP_REFRESH_MS` | `345600000` (4 d) | Token refresh interval |
| `ALEXA_MCP_WS_MQTT` | `false` | `true` opens Amazon's push connection. No tool uses it |
| `ALEXA_MCP_LOGIN_CHECK_MS` | `3600000` (1 h) | How often to check that Amazon still accepts the login. `0` = off |
| `ALEXA_MCP_ALERT_WEBHOOK` | – | URL that gets a JSON POST when a re-login is needed and when the login works again (e.g. a Home Assistant webhook). Never logged |
| `ALEXA_MCP_DEVICE_NAME` | `alexa-mcp` | *(login)* Name of the device the login registers; Amazon shows "&lt;first name&gt;'s &lt;name&gt;". Applies to a login from scratch (no token file) |
| `ALEXA_MCP_ALLOW_WRITE` | – | `1` enables the destructive tools |
| `ALEXA_MCP_AUTH_PATH` | `/data/alexa.json` | Token file location (on the `alexa-mcp-data` volume) |
| `TOOLS_LIST_TTL_MS` | `3600000` (1 h) | How long a 2026-07-28 client may cache `tools/list` (`cacheScope: public`: the list is the same for every caller). After switching `ALEXA_MCP_ALLOW_WRITE`, reconnect the client or it may show the old tool list until this runs out |
| `PORT` / `BIND` | `8080` / `0.0.0.0` | Listen port / address inside the container (no host port is published) |
| `MCP_ALLOWED_HOSTS` | – (guard off) | Comma-separated `Host` allowlist for `/mcp` (421 otherwise). `name:*` = any port. Not your public hostname — see below |
| `MCP_ALLOWED_ORIGINS` | `https://<each allowed host>` | `Origin` allowlist (403 otherwise), applied even without `MCP_ALLOWED_HOSTS`; no `Origin` header always passes |
| `REQUIRE_POMERIUM_IDENTITY` | `false` | Verify Pomerium's identity assertion on every `/mcp` request (401 otherwise) |
| `POMERIUM_JWKS_URL` | – | Pomerium's JWKS, e.g. `https://<host>/.well-known/pomerium/jwks.json`. Required when the gate is on |
| `POMERIUM_AUDIENCE` | – | Expected `aud` (the route host). Verified when set — strongly recommended |
| `POMERIUM_ISSUER` | – | Expected `iss`. Verified only when set |
| `POMERIUM_IDENTITY_HEADER` | `x-pomerium-assertion,x-pomerium-jwt-assertion` | Header(s) carrying the assertion JWT |

## Security & privacy

- The session token is stored **only** in `/data/alexa.json` in the `alexa-mcp-data` volume
  (mode `0600`). It is never logged or committed —
  the Alexa libraries' own debug output (which includes the token and cookies) is filtered before
  it reaches a log. Treat that file, and backups of the volume, like a password.
- The login page is published only by the one-off login container, only on the host LAN IP you
  give it, and only while that container runs.
- To fully sign out, remove the registered device, "&lt;your first name&gt;'s alexa-mcp", from
  *Amazon → Manage Your Content and Devices* (that revokes the login), then `docker stop alexa-mcp`
  and delete the token with
  `docker run --rm -v alexa-mcp-data:/data ghcr.io/jb09/alexa-mcp:latest rm /data/alexa.json`.

## Known limitations

- **Unofficial API** — can break whenever Amazon changes it.
- **Device deletion may not be permanent** if the underlying source still advertises the device:
  a skill that is still linked (and whose backend responds) or a Matter bridge will re-add it on
  the next discovery. Orphans whose backend is gone (unlinked skill, removed integration) stay
  deleted.
- **Matter duplicate devices** (the same device appearing once per Alexa Echo/hub that acts as a
  Matter controller) are an Alexa-side artifact, not a bridge misconfiguration. Deleting the
  redundant copies works, but new ones can reappear if the Matter bridge is re-commissioned.

See [ARCHITECTURE.md](./ARCHITECTURE.md) for the auth flow, endpoint reference, and
implementation notes.

## License

[MIT](./LICENSE) © Sascha Nordquist. This project started from
[snordquist/alexa-mcp](https://github.com/snordquist/alexa-mcp), by way of
[pagueru/alexa-mcp](https://github.com/pagueru/alexa-mcp).
