import { readFile } from "node:fs/promises";

/**
 * The routines guide that alexa_get_guide serves. It sits in docs/ beside
 * dist/, both in the repository and in the image (/app/docs), so the path is
 * resolved from this compiled module rather than the working directory.
 */
export const GUIDE_URL = new URL("../docs/home-assistant-routines.md", import.meta.url);

/** The guide's Markdown. Throws when the file is missing (e.g. an image built without docs/). */
export async function readGuide(url: URL = GUIDE_URL): Promise<string> {
  return readFile(url, "utf8");
}

/**
 * Sent to every client at connection time (the MCP `instructions` field), so
 * Claude knows the routine pattern and where the full guide is before it
 * calls a tool. Keep it short: it is in every conversation's context, while
 * the guide itself (alexa_get_guide) is loaded only when needed.
 */
export const SERVER_INSTRUCTIONS = [
  "alexa-mcp manages an Amazon Alexa account through Amazon's unofficial API: routines, smart-home devices and scenes, and Echo controls.",
  "- Before creating or changing a routine that runs a Home Assistant script (an Alexa scene), call alexa_get_guide (read-only) and follow it.",
  "- Default action: {type: \"Alexa.TextCommand\", operationPayload: {text: \"turn on <scene name>\"}}, with the exact name of a type \"SCENE\" entity from alexa_list_scenes. A direct sceneActivate action is only for scripts that don't answer on the Echo that was asked, when Alexa misreads the text (see the guide).",
  "- Check new phrases against alexa_list_routines: a phrase another routine uses conflicts.",
  "- Preview writes with dryRun: true and show the user the routine's name, phrases and action first. Write tools need confirm: true.",
].join("\n");
