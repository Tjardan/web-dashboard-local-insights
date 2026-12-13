/** Synthetic Codex rollout builders for tests — no real conversations. */

export interface FixtureOpts {
  id?: string;
  cwd?: string;
  originator?: string;
  source?: unknown;
  git?: { branch?: string; repository_url?: string };
  parent?: string;
  model?: string;
  effort?: string;
  turns?: Array<{ user: string; assistant: string }>;
  /** Omit session_meta entirely */
  noMeta?: boolean;
}

let ord = 0;
const line = (type: string, payload: unknown, ts = "2026-12-13T10:00:00.000Z") =>
  JSON.stringify({ timestamp: ts, ordinal: ord++, type, payload });

const msg = (role: string, kind: string, text: string, extra: Record<string, unknown> = {}) =>
  line("response_item", { type: "message", role, content: [{ type: kind, text }], ...extra });

export function buildRollout(o: FixtureOpts = {}): string {
  const id = o.id ?? "01a27016-5def-7200-ac42-acd9ac6bb5bb";
  const out: string[] = [];
  if (!o.noMeta) {
    out.push(
      line("session_meta", {
        id,
        cwd: o.cwd ?? "C:\\Projects\\astra-lab",
        originator: o.originator ?? "codex_exec",
        source: o.source ?? "exec",
        cli_version: "0.0.0-test",
        model_provider: "openai",
        base_instructions: { text: "SECRET-BASE-INSTRUCTIONS" },
        timestamp: "2026-12-13T09:59:00.000Z",
        ...(o.git ? { git: o.git } : {}),
        ...(o.parent ? { forked_from_id: o.parent } : {}),
      }),
    );
  }
  out.push(line("event_msg", { type: "task_started" }));
  out.push(line("response_item", { type: "additional_tools", role: "developer", tools: ["TOOL-LIST-SECRET"] }));
  out.push(msg("developer", "input_text", "DEVELOPER-SECRET system prompt"));
  out.push(
    msg("user", "input_text", "<environment_context>\n  <cwd>ENV-SECRET</cwd>\n</environment_context>", {
      internal_chat_message_metadata_passthrough: { client_authored: false },
    }),
  );
  out.push(msg("user", "input_text", "# AGENTS.md instructions for C:\\x\n\nAGENTS-SECRET"));
  out.push(
    line("turn_context", { model: o.model ?? "gpt-6.3-astra", effort: o.effort ?? "medium", cwd: o.cwd }),
  );
  for (const t of o.turns ?? [{ user: "Noem de naam van je mode", assistant: "GPT-6 ontvangen" }]) {
    out.push(msg("user", "input_text", t.user));
    out.push(line("response_item", { type: "reasoning", summary: [], encrypted_content: "REASONING-SECRET" }));
    out.push(line("response_item", { type: "function_call", name: "shell", arguments: "{\"cmd\":\"TOOLCALL-SECRET\"}" }));
    out.push(line("response_item", { type: "function_call_output", output: "TOOLOUTPUT-SECRET" }));
    out.push(msg("assistant", "output_text", t.assistant, { phase: "final_answer" }));
    out.push(line("event_msg", { type: "token_count", info: null, rate_limits: { secret: "TOKEN-SECRET" } }));
  }
  out.push(line("event_msg", { type: "task_complete" }));
  return out.join("\n") + "\n";
}

export const SECRETS = [
  "SECRET-BASE-INSTRUCTIONS", "TOOL-LIST-SECRET", "DEVELOPER-SECRET", "ENV-SECRET",
  "AGENTS-SECRET", "REASONING-SECRET", "TOOLCALL-SECRET", "TOOLOUTPUT-SECRET", "TOKEN-SECRET",
];
