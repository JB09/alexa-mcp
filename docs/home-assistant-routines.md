# Alexa routines for Home Assistant: patterns and pitfalls

A routine can run a Home Assistant script and even speak an answer from it, but Amazon's timing
decides how reliably. This page covers the pattern that works, how to answer on the Echo that was
asked, how one script can tell several phrases apart, and how to test it all from an MCP client.
Measurements are from one household on 2026-12-12, with Alexa Media Player v5.24.1; Amazon's
behavior can change. The server serves this page to Claude through the read-only `alexa_get_guide`
tool, so edits here reach Claude with the next image.

## The basic pattern

1. **Expose the script to Alexa.** Add it to `include_entities` under `alexa: smart_home:` in
   `configuration.yaml`, with an `entity_config` name that no other Alexa device uses. The block has
   no reload: restart Home Assistant, then run discovery. Check that `alexa_list_scenes` with
   `type: "SCENE"` shows it.
   - Discovery: "Alexa, discover devices", or `alexa_text_command` with `discover devices`. In
     testing, Alexa Media Player's `alexa_media.discover_smart_home_devices` didn't make the new
     scene appear within a minute; a voice discovery did. A second discovery started while one runs
     fails with "Discovery could not be completed at this moment".
2. **Create the routine.** Its phrases, and one action: the text command `turn on <scene name>`.
   Alexa says nothing when it turns the scene on, so there's no extra "OK". Phrases are fixed: a
   routine has no slots or wildcards, so a spoken number or choice can't reach the script.
3. **Which Echo runs the command.** A voice routine's text command runs on the Echo you spoke to
   by default (see the README). Keep it that way when the script answers: the command lands in that
   Echo's voice history, so a command pinned to one Echo makes that Echo the "last called" one, and
   the answer goes there instead of to the Echo that was asked.

## Speaking an answer

A scene can't reply, so the script speaks through Alexa Media Player:
`notify.alexa_media_last_called` with `data: {type: tts}` speaks on the Echo that was spoken to
last.

Alexa Media Player learns that Echo from Amazon's voice history, and Amazon's delay varies: on the
same day the Echo showed up at once for two spoken questions, and only after 18 seconds for a
third. `alexa_media.update_last_called` asks for a refresh, but it can't make Amazon faster.

| Approach | When Amazon is quick | When Amazon lags | Trade-off |
|---|---|---|---|
| Refresh, wait at most ~2 s, answer | ~7 s from question to answer | ~9 s | May answer on the Echo used before |
| Refresh and wait until the Echo shows up (up to ~24 s) | ~7 s | 20 s or more | Right Echo, slow answer |

For quick questions (a status, a yes/no) the short wait is the better default.

## Telling phrases apart

One script can serve several routines (for example "is the washer done", "is the dryer done", "is
the laundry done") and still answer each differently, by reading what was said:

- Amazon records the spoken phrase on that Echo's voice history, a few seconds before the
  routine's own `turn on <scene>` command.
- `alexa_media.get_history_records` (with `entity_id` and `entries` in `data`, not as a target)
  waits for Amazon and stores that Echo's newest entries, newest first, on its `history_records`
  attribute: `timestamp`, `summary` (the words heard) and `response`. Entries without words (other
  Echos that heard the wake word, and Alexa Media Player's own speech, whose summary is `,`) are
  left out. The fetch covers only the account's last few entries, and took 0.33 to 0.44 s.
- Alexa Media Player clears the attribute about 10 ms later, the next time the Echo's state is
  written. Read it in the very next step.

Caveats:

- Sometimes Amazon records no words for a request, and the phrase arrives as late as the Echo
  (above). The script needs a fallback answer, such as one that covers every case.
- Every fetch puts the last few transcripts into Home Assistant's history database (kept 10 days
  by default).
- Amazon's history knows who spoke (voice ID), but Alexa Media Player doesn't pass it on.

The reusable helper script below returns `{echo, heard}`. It waits up to 24 s for the Echo, so use
it where a slower answer is acceptable:

```yaml
alexa_last_request:
  alias: 'Alexa: last request'
  description: >-
    For scripts that Alexa routines run as scenes. Finds the Echo that was just spoken to and what
    was said to it, so one script can answer differently per phrase. Returns {echo, heard}: echo is
    the Echo's media_player entity ('' if none was spoken to in the last 30 seconds), heard is Alexa's
    transcription of the phrase ('' if Alexa didn't record it, which happens). Call it with response_variable,
    passing the routine's own text command in ignore. Uses Alexa Media Player. Amazon can take up
    to ~20 s to report a request, so this waits up to 24 s: fine for longer tasks, too slow for quick
    answers. When Amazon is quick it adds about 0.4 s (0.7 s when nothing is heard).
  icon: mdi:account-voice
  mode: parallel
  max: 5
  fields:
    ignore:
      description: >-
        Phrases to skip, compared case-insensitively: the routine's own text command, e.g. "turn on
        Laundry Status".
      example: turn on Laundry Status
      name: Ignore
      selector:
        text:
          multiple: true
  sequence:
  - note: The question was asked a few seconds before this run started.
    variables:
      heard: ''
      skip: |-
        {%- set i = ignore if ignore is defined else [] -%}
        {{ ([i] if i is string else i) | map('lower') | list }}
      started: '{{ now().timestamp() }}'
  - note: >-
      Amazon can take up to ~20 seconds to report a spoken request (18 s seen on 2026-12-12), so refresh
      up to 6 times (about 24 seconds). It often passes at once.
    repeat:
      sequence:
      - note: >-
          Which Echo was spoken to last can lag; ask Alexa Media Player to refresh it.
        action: alexa_media.update_last_called
      - note: >-
          Done once the last-called Echo was spoken to within 30 seconds of this run starting.
        wait_template: |-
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
  - if:
    - condition: template
      value_template: '{{ echo != '''' }}'
    then:
    - note: >-
        Nothing heard can mean the read missed the stored records, so fetch and read once more. If
        Alexa really didn't record the words, heard stays ''.
      repeat:
        sequence:
        - note: >-
            Stores that Echo's newest records, newest first, on its history_records attribute. Alexa
            Media Player clears them again about 10 ms later, so they are read in the very next step.
          action: alexa_media.get_history_records
          data:
            entity_id: '{{ echo }}'
            entries: 5
        - note: >-
            The newest phrase from the 20 seconds before this run, skipping the routine's own command.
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
        - '{{ heard != '''' or repeat.index >= 2 }}'
  - variables:
      result:
        echo: '{{ echo }}'
        heard: '{{ heard }}'
  - stop: Found the last request
    response_variable: result
```

A caller passes the routine's own command to skip, then branches on what was heard:

```yaml
sequence:
  - action: script.alexa_last_request
    data:
      ignore: ["turn on Laundry Status"]
    response_variable: request
  - action: notify.alexa_media_last_called
    data:
      message: >-
        {% if 'wash' in request.heard %}…washer answer…{% elif 'dryer' in request.heard %}…dryer
        answer…{% else %}…answer for both…{% endif %}
      data:
        type: tts
```

Match on a keyword rather than a whole phrase: `summary` is Alexa's transcription without "Alexa",
e.g. "is the washer done". A keyword like "dry" can match other words ("laundry"); test each phrase.

## Measured timings

Seconds after the question, from Alexa's activity history and Home Assistant traces (2026-12-12):

| Step | Seconds |
|---|---|
| The routine sends `turn on <scene>` | 2.8 to 4.1 |
| Home Assistant starts the script | 3.7 to 4.8 |
| The answer is spoken (Echo known at once) | 6.8 to 6.9 |
| Home Assistant learns which Echo was asked | 0 (immediate) to 18.2 |
| One `get_history_records` fetch | 0.33 to 0.44 |

## Testing from an MCP client

- `alexa_trigger_routine` runs a routine on a given Echo, and alexa-remote2 swaps the "Echo you
  spoke to" placeholders for that Echo. No spoken phrase is recorded, and the time until the
  routine's command runs varied from 2.5 to 36 seconds.
- `alexa_text_command` with a routine phrase starts the routine, but its steps aimed at "the Echo
  you spoke to" don't run: a typed command has no such Echo.
- To imitate speech for phrase matching, type the phrase, then trigger the routine on the same
  Echo. Because of the variable delay above, it often falls outside the phrase window; ask by voice
  for a real test.
- Read what happened with `alexa_get_activity`. Its `utteranceType` tells the entries apart:
  `GENERAL` is speech (the words are in a `CUSTOMER_TRANSCRIPT` item), `DEVICE_ARBITRATION` is
  another Echo that heard the wake word, `ROUTINES_OR_TAP_TO_ALEXA` is a routine's text command (or
  a typed command), and `ROUTINES_3P` is Alexa Media Player speaking. Home Assistant's script
  traces show the rest.

## When a custom skill is better

An Alexa custom skill, with Home Assistant's `intent_script` behind it, replies on the Echo that
asked, takes slots ("how much time is left on {washer}"), and doesn't depend on the voice history
at all. It needs a working skill in the Amazon developer console. A routine can still call it, with
the text command `ask <invocation name> …`.
