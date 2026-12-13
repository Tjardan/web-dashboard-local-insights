/**
 * Turns OpenAI Codex rollout records into the shared ConversationTurn[] shape.
 *
 * A rollout (`~/.codex/sessions/YYYY/MM/DD/rollout-<ts>-<threadId>.jsonl`) is
 * JSONL with the envelope `{ timestamp, ordinal, type, payload }`. The types
 * that matter here:
 *
 *   session_meta   id, cwd, originator, source, cli_version, git, fork parent
 *   turn_context   model + effort of a turn (the last one wins)
 *   response_item  payload.type "message" with role user / assistant / developer
 *   event_msg      user_message / agent_message (older rollouts; used only as a
 *                  fallback when a file has no response_item messages)
 *
 * What is indexed and what is dropped:
 *
 *   kept     user messages the person typed, assistant messages (commentary and
 *            final answer — both are shown to the user)
 *   dropped  developer / system messages, reasoning (and encrypted_content),
 *            function_call / function_call_output / custom_tool_call(_output),
 *            additional_tools, world_state, token_count, token_usage_record,
 *            anything carrying auth or rate-limit data — none of these types is
 *            ever read
 *   dropped  harness injections that arrive as `user` messages: the AGENTS.md
 *            block, <environment_context>, skill lists, … (see INJECTED_TAGS),
 *            and any message Codex marks `client_authored: false`
 *
 * Like the Claude reader, this keeps the index free of text the user did not
 * write and that repeats verbatim across sessions.
 */

import type { ConversationTurn } from "./types.js";

export interface CodexRecord {
  timestamp?: string;
  type?: string;
  payload?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface CodexMeta {
  id: string;
  cwd: string;
  /** Who started the thread: codex_exec, codex_cli_rs, Codex Desktop, an app-server client, … */
  originator: string;
  /** Raw `source` ("exec", "cli", "vscode", "mcp", …); object forms are reduced to their first key */
  source: string;
  cliVersion: string;
  /** Thread this one was forked from or spawned by */
  parentId: string;
  gitBranch: string;
  gitRepo: string;
  /** Timestamp from session_meta (ISO) */
  timestamp: string;
}

export interface ParsedCodexRollout {
  meta: CodexMeta;
  turns: ConversationTurn[];
  /** model / effort of the last turn_context */
  model: string;
  effort: string;
  /** Earliest timestamp in the file (ISO), or '' */
  creationDate: string;
  /** Number of lines that were not valid JSON */
  skippedLines: number;
}

// ─── Harness injections ──────────────────────────────────────────────────────

const INJECTED_TAGS = [
  "environment_context",
  "user_instructions",
  "instructions",
  "INSTRUCTIONS",
  "skills_instructions",
  "permissions instructions",
  "collaboration_mode",
  "turn_aborted",
  "user_shell_command",
  "subagent_notification",
  "skill",
  "plugins",
  "apps",
  "world_state",
  // attachment wrappers around input_image / input_audio parts (carry the local path)
  "image",
  "audio",
];

const INJECTED_RE = new RegExp(
  `<(${INJECTED_TAGS.join("|")})(?:\\s[^>]*)?>[\\s\\S]*?</\\1>`,
  "gi",
);
const INJECTED_OPEN_RE = new RegExp(
  `<(${INJECTED_TAGS.join("|")})(?:\\s[^>]*)?>[\\s\\S]*$`,
  "i",
);
/** Codex prepends the AGENTS.md chain as a user message with this heading */
const AGENTS_HEADING_RE = /^\s*#\s*AGENTS\.md instructions\b/i;

export function stripCodexInjections(text: string): string {
  if (AGENTS_HEADING_RE.test(text)) return "";
  return text
    .replace(INJECTED_RE, " ")
    .replace(INJECTED_OPEN_RE, " ")
    .replace(/[ \t]+/g, " ")
    .trim();
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function obj(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
}

/** Visible text of a message payload: input_text / output_text / text parts only. */
function messageText(payload: Record<string, unknown>): string {
  const content = payload["content"];
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      const p = obj(part);
      if (!p) return "";
      const t = str(p["type"]);
      if (t !== "input_text" && t !== "output_text" && t !== "text") return "";
      return str(p["text"]);
    })
    .filter(Boolean)
    .join("\n");
}

/** Codex flags harness-written user messages with client_authored: false. */
function isClientAuthored(payload: Record<string, unknown>): boolean {
  const meta = obj(payload["internal_chat_message_metadata_passthrough"]);
  return !(meta && meta["client_authored"] === false);
}

function parentIdOf(payload: Record<string, unknown>): string {
  for (const k of ["forked_from_id", "forked_from_thread_id", "parent_thread_id", "parent_session_id"]) {
    const v = str(payload[k]);
    if (v) return v;
  }
  // source: { subagent: { thread_spawn: { parent_thread_id } } }
  const src = obj(payload["source"]);
  const spawn = obj(obj(src?.["subagent"])?.["thread_spawn"]);
  return str(spawn?.["parent_thread_id"]);
}

function sourceOf(v: unknown): string {
  if (typeof v === "string") return v;
  const o = obj(v);
  return o ? (Object.keys(o)[0] ?? "") : "";
}

// ─── Parser ──────────────────────────────────────────────────────────────────

/**
 * Parse the whole text of a rollout file. Malformed lines (a partial last
 * write, corruption) are skipped; missing metadata yields empty strings.
 */
export function parseCodexRollout(text: string): ParsedCodexRollout | undefined {
  const meta: CodexMeta = {
    id: "", cwd: "", originator: "", source: "", cliVersion: "",
    parentId: "", gitBranch: "", gitRepo: "", timestamp: "",
  };
  let haveMeta = false;
  let model = "";
  let effort = "";
  let creationDate = "";
  let skippedLines = 0;

  type Msg = { role: "user" | "assistant"; text: string; ts: string };
  const responseMsgs: Msg[] = [];
  const eventMsgs: Msg[] = [];

  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let rec: CodexRecord;
    try {
      rec = JSON.parse(line) as CodexRecord;
    } catch {
      skippedLines++;
      continue;
    }
    const payload = obj(rec.payload);
    if (!payload || typeof rec !== "object" || rec === null) continue;
    const ts = str(rec.timestamp);
    if (!creationDate && ts) creationDate = ts;

    switch (rec.type) {
      case "session_meta": {
        if (haveMeta) break; // forks replay the parent's meta; the first is our own
        haveMeta = true;
        meta.id = str(payload["id"]) || str(payload["session_id"]);
        meta.cwd = str(payload["cwd"]);
        meta.originator = str(payload["originator"]);
        meta.source = sourceOf(payload["source"]);
        meta.cliVersion = str(payload["cli_version"]);
        meta.parentId = parentIdOf(payload);
        meta.timestamp = str(payload["timestamp"]);
        const git = obj(payload["git"]);
        if (git) {
          meta.gitBranch = str(git["branch"]);
          meta.gitRepo = str(git["repository_url"]);
        }
        break;
      }
      case "turn_context": {
        const m = str(payload["model"]);
        const e = str(payload["effort"]);
        if (m) model = m;
        if (e) effort = e;
        if (!meta.cwd && str(payload["cwd"])) meta.cwd = str(payload["cwd"]);
        break;
      }
      case "response_item": {
        if (payload["type"] !== "message") break;
        const role = payload["role"];
        if (role !== "user" && role !== "assistant") break; // developer/system: never
        if (role === "user" && !isClientAuthored(payload)) break;
        const t = messageText(payload);
        responseMsgs.push({ role, text: t, ts });
        break;
      }
      case "event_msg": {
        const pt = payload["type"];
        if (pt === "user_message") eventMsgs.push({ role: "user", text: str(payload["message"]), ts });
        else if (pt === "agent_message") eventMsgs.push({ role: "assistant", text: str(payload["message"]), ts });
        break;
      }
      default:
        break; // reasoning, tool calls, token usage, world_state, …
    }
  }

  const hasConversation = responseMsgs.length > 0;
  if (!haveMeta && !hasConversation && eventMsgs.length === 0) return undefined;

  const msgs = hasConversation ? responseMsgs : eventMsgs;
  const turns: ConversationTurn[] = [];
  let current: ConversationTurn | null = null;
  const aiParts: string[] = [];
  const flush = () => {
    if (!current) return;
    current.aiResponse = aiParts.join("\n\n").trim();
    turns.push(current);
    aiParts.length = 0;
    current = null;
  };

  for (const m of msgs) {
    if (m.role === "user") {
      const prompt = stripCodexInjections(m.text);
      if (!prompt) continue;
      flush();
      current = {
        turnIndex: turns.length,
        timestamp: m.ts,
        userMessage: prompt,
        aiResponse: "",
        modelId: model,
        toolCalls: [],
      };
    } else {
      const t = m.text.trim();
      if (t && current) aiParts.push(t);
    }
  }
  flush();

  if (turns.length === 0) return undefined;
  if (!meta.timestamp) meta.timestamp = creationDate;
  return { meta, turns, model, effort, creationDate: meta.timestamp || creationDate, skippedLines };
}

/** Title: first user message, whitespace collapsed, cut to 60 chars. */
export function codexSessionTitle(turns: ConversationTurn[]): string {
  const first = turns[0]?.userMessage.replace(/\s+/g, " ").trim() ?? "";
  return first ? first.slice(0, 60) : "Untitled";
}
