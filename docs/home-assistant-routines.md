# Alexa routines for Home Assistant: patterns and pitfalls

How an Alexa routine runs a Home Assistant script, answers on the Echo that was asked, and tells
phrases apart. Measured in one household on 2026-12-12 with Alexa Media Player v5.24.1; Amazon's
behavior can change. Claude reads this page through the read-only `alexa_get_guide` tool.

## Expose the script

1. Add it to `include_entities` under `alexa: smart_home:` in `configuration.yaml`, with an
   `entity_config` name that no other Alexa device uses (see [Scene names](#scene-names)). There
   is no reload: restart Home Assistant.
2. Discover with "Alexa, discover devices" or `alexa_text_command` `discover devices` (Alexa Media
   Player's `alexa_media.discover_smart_home_devices` didn't work in testing). A second discovery
   while one runs fails with "Discovery could not be completed". The scene shows up in
   `alexa_list_scenes` (`type: "SCENE"`) within 1–2 minutes; a renamed scene keeps its id.
3. Routine phrases are fixed: no slots or wildcards, so a spoken number or choice can't reach the
   script.

## Choose the routine's action

| Script | `turn on <scene>` reaches the scene | Action |
|---|---|---|
| Answers on the Echo that was asked | Yes | Text command |
| Answers on the Echo that was asked | No | Rename the scene, keep the text command |
| Only acts, or speaks on a fixed Echo | Yes | Text command |
| Only acts, or speaks on a fixed Echo | No | Rename the scene, or the direct scene action |

**Text command** (default): `{type: "Alexa.TextCommand", operationPayload: {text: "turn on <scene
name>"}}`. Alexa reads the text like speech, so it finds the scene by name and survives
re-discovery. A voice routine runs it on the Echo you spoke to (see the README); keep that when the
script answers, because the command also marks that Echo in Amazon's voice history.

**Direct scene action**: `{type: "Alexa.SmartHome.Batch", operationPayload: {target: "<scene id
from alexa_list_scenes>", operations: [{type: "sceneActivate"}]}}`. This is the shape the Alexa app
stores (read an app-built routine with `alexa_get_routine`); the server fills in `customerId`,
`locale` and the skill id. There is no text to misread and the script starts about 2 s sooner, but:

- It names the scene by id: update the routine if the scene is ever re-discovered with a new id.
- It starts the script before Home Assistant knows which Echo was asked. Never use it for a script
  that answers on that Echo (see [Speaking an answer](#speaking-an-answer)).

### Scene names

A text command goes through the same language understanding as speech, so the scene name is just
more words. Words that belong to Alexa's own features send the command there, and nothing reaches
Home Assistant:

| Text command | `alexa_get_activity` domain / intent | Result |
|---|---|---|
| `turn on Laundry Status` | `HomeAutomation` / `TurnOnApplianceIntent` | Script started 0.9 s later |
| `turn on Harmony Pause` | `Global` / `PlayIntent` | Nothing |
| `turn on Harmony Play` | `LaunchNativeAppIntent` | "I'm not quite sure how to help you with that." |
| `turn on Self Destruct` (an Alexa Easter egg) | `NavigateIntent` | Same reply |

- **Check before building the routine:** send `turn on <scene name>` with `alexa_text_command` and
  read its entry (`utteranceType: ROUTINES_OR_TAP_TO_ALEXA`) with `alexa_get_activity`. Only
  `HomeAutomation` / `TurnOnApplianceIntent` reached the scene. When it does, the script really runs.
- **Keep out of names:** play, pause, resume, stop, skip, next, previous, shuffle, repeat, volume,
  mute, open, launch, start, other words Alexa uses for media, apps, timers, alarms or calls, and
  Alexa's own features and Easter eggs.
- **The spoken phrase can be taken too:** "Alexa, pause the TV" went to Alexa's video features, not
  to the device named "TV". Routine phrases are checked first, so give such a wording its own
  routine.

## Speaking an answer

A scene can't reply, so the script speaks with Alexa Media Player:
`notify.alexa_media_last_called` with `data: {type: tts}` speaks on the Echo that was spoken to
last. Alexa Media Player learns that Echo from Amazon's voice history, which reported it at once
for some questions and 18 s late for another. `alexa_media.update_last_called` asks for a refresh
but can't make Amazon faster.

| Approach | Amazon quick | Amazon slow | Trade-off |
|---|---|---|---|
| Refresh, wait at most ~2 s, answer | ~7 s from question to answer | ~9 s | May answer on the Echo used before |
| Refresh, wait for the Echo (up to ~24 s) | ~7 s | 20 s or more | Right Echo, slow answer |

The short wait suits quick questions, and works with the text command: the script starts 3.7–4.8 s
after the phrase, and the command marks the Echo. With the direct scene action the laundry script
started 2.5 s after the phrase, its 2 s wait timed out, and it answered on the Echo from a request
five minutes earlier; Amazon reported the right Echo 7.6 s after the phrase. A ~6 s wait would have
caught that one, but is no faster than the text command and still fails when Amazon is slower.

## Telling phrases apart

One script can serve several routines ("is the washer done", "is the dryer done", "is the laundry
done") and answer each differently by reading what was said:

- Amazon records the phrase in that Echo's voice history a few seconds before the routine's own
  `turn on <scene>`.
- `alexa_media.get_history_records` (`entity_id` and `entries` in `data`, not as a target) stores
  the Echo's newest entries, newest first, on its `history_records` attribute: `timestamp`,
  `summary` (the words heard, without "Alexa") and `response`. Entries without words are left out.
  It covers only the account's last few entries and took 0.33–0.44 s.
- Alexa Media Player clears the attribute about 10 ms later: read it in the very next step.
- Amazon sometimes records no words, and the phrase can arrive as late as the Echo, so keep a
  fallback answer that covers every case. Each fetch stores the last few transcripts in Home
  Assistant's history (10 days by default). Voice ID isn't passed on.

A reusable helper that returns `{echo, heard}`. It waits up to 24 s for the Echo, so use it where a
slow answer is acceptable:

```yaml
alexa_last_request:
  alias: 'Alexa: last request'
  description: >-
    Returns {echo, heard}: the Echo spoken to in the last 30 s ('' if none) and Alexa's transcription
    of the phrase ('' if not recorded). Waits up to 24 s for Amazon. Call it with response_variable,
    passing the routine's own text command in ignore.
  icon: mdi:account-voice
  mode: parallel
  max: 5
  fields:
    ignore:
      description: Phrases to skip, case-insensitive, e.g. "turn on Laundry Status".
      selector:
        text:
          multiple: true
  sequence:
  - variables:
      heard: ''
      skip: |-
        {%- set i = ignore if ignore is defined else [] -%}
        {{ ([i] if i is string else i) | map('lower') | list }}
      started: '{{ now().timestamp() }}'
  - note: Amazon can take ~20 s to report a request, so refresh up to 6 times.
    repeat:
      sequence:
      - action: alexa_media.update_last_called
      - wait_template: |-
          {%- set ts = states.media_player | selectattr('attributes.last_called', 'eq', true) | map(attribute='attributes.last_called_timestamp') | select('number') | list -%}
          {{ ts | count > 0 and (ts | max) / 1000 > started - 30 }}
        timeout:
          seconds: 4
      until:
      - '{{ wait.completed or repeat.index >= 6 }}'
  - variables:
      echo: |-
        {%- set ts = states.media_player | selectattr('attributes.last_called', 'eq', true) | selectattr('attributes.last_called_timestamp', 'number') | list -%}
        {{ (ts | first).entity_id if ts and (ts | first).attributes.last_called_timestamp / 1000 > started - 30 else '' }}
  - if: "{{ echo != '' }}"
    then:
    - note: Nothing heard can mean the read missed the stored records, so try twice.
      repeat:
        sequence:
        - action: alexa_media.get_history_records
          data:
            entity_id: '{{ echo }}'
            entries: 5
        - note: The newest phrase from the 20 s before this run. Read at once, it is cleared ~10 ms later.
          variables:
            heard: |-
              {%- set ns = namespace(text='') -%}
              {%- for r in (state_attr(echo, 'history_records') or []) -%}
                {%- if not ns.text and (r.timestamp | float(0)) / 1000 > started - 20 and (r.summary | lower) not in skip -%}
                  {%- set ns.text = r.summary -%}
                {%- endif -%}
              {%- endfor -%}
              {{ ns.text }}
        until:
        - "{{ heard != '' or repeat.index >= 2 }}"
  - variables:
      result:
        echo: '{{ echo }}'
        heard: '{{ heard }}'
  - stop: Found the last request
    response_variable: result
```

A caller skips its own command and branches on a keyword (test each phrase: "dry" also matches
"laundry"):

```yaml
sequence:
  - action: script.alexa_last_request
    data:
      ignore: ["turn on Laundry Status"]
    response_variable: request
  - action: notify.alexa_media_last_called
    data:
      message: >-
        {% if 'wash' in request.heard %}…{% elif 'dryer' in request.heard %}…{% else %}…both…{% endif %}
      data:
        type: tts
```

## Measured timings

Seconds after the spoken phrase (Alexa's activity history and Home Assistant traces, 2026-12-12):

| Step | Seconds |
|---|---|
| The routine sends `turn on <scene>` | 2.8–4.1 |
| The script starts: text command | 3.7–4.8 (0.9 after the command) |
| The script starts: direct scene action | 2.3–2.5 |
| The answer is spoken (Echo known at once) | 6.8–6.9 |
| Home Assistant learns which Echo was asked | 0–18.2 |
| One `get_history_records` fetch | 0.33–0.44 |

## Testing from an MCP client

- `alexa_trigger_routine` runs a routine on a given Echo (alexa-remote2 swaps the "Echo you spoke
  to" placeholders for it). No phrase is recorded, and the routine's command ran 2.5–36 s later.
- `alexa_text_command` with a routine phrase starts the routine, but its steps aimed at "the Echo you
  spoke to" don't run.
- To imitate speech for phrase matching, type the phrase, then trigger the routine on the same Echo.
  The variable delay often misses the phrase window; ask by voice for a real test.
- In `alexa_get_activity`, `utteranceType` is `GENERAL` for speech (words in a `CUSTOMER_TRANSCRIPT`
  item), `DEVICE_ARBITRATION` for another Echo that heard the wake word,
  `ROUTINES_OR_TAP_TO_ALEXA` for a routine's or typed command, and `ROUTINES_3P` for Alexa Media
  Player speaking. Home Assistant's script traces show the rest.

## When a custom skill is better

An Alexa custom skill with Home Assistant's `intent_script` replies on the Echo that asked, takes
slots ("how much time is left on {washer}") and doesn't need the voice history, but needs a working
skill in the Amazon developer console. A routine can still call it with the text command
`ask <invocation name> …`.
