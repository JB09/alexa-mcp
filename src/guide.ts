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
  "- Before creating or changing a routine that runs or answers from a Home Assistant script, call alexa_get_guide (read-only) and follow it.",
  "- A routine runs a Home Assistant script through a scene: its action is {type: \"Alexa.TextCommand\", operationPayload: {text: \"turn on <scene name>\"}}, with the exact name of an entity that alexa_list_scenes lists with type \"SCENE\". Don't build Alexa.SmartHome.Batch actions: their payload is undocumented.",
  "- Check new phrases against alexa_list_routines: a phrase another routine already uses conflicts.",
  "- Preview a write with dryRun: true, and show the user the routine's name, phrases and action before writing. Write tools need confirm: true.",
  "- A voice routine's text command runs on the Echo that was spoken to unless the action names a device or ALEXA_MCP_DEFAULT_DEVICE is set. Keep that default when the script speaks an answer.",
].join("\n");
