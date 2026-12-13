/**
 * OpenAI Codex session storage reader (Codex CLI, Codex desktop app, and Codex
 * tasks started by the Claude Code plugin — they all write the same rollouts).
 *
 * Layout: ~/.codex/sessions/YYYY/MM/DD/rollout-<timestamp>-<threadId>.jsonl
 *         ~/.codex/archived_sessions/rollout-*.jsonl   (when present)
 * `CODEX_HOME` relocates ~/.codex.
 *
 * PRIVACY: this provider is OFF by default. The MCP server is also used from
 * work sessions, so Codex history only becomes searchable when the user opts
 * in explicitly:
 *
 *   DEVPULSE_CODEX=1                    turn the provider on
 *   DEVPULSE_CODEX_WORKSPACES=a;b;c     optional allowlist of workspace paths
 *                                       (prefix match, case-insensitive,
 *                                       separated by `;` or newlines)
 *
 * With an allowlist, a rollout outside it is never parsed past its first line
 * (session_meta) and never written to the parse cache. Both variables are read
 * on every call, not at import time.
 *
 * Double indexing: a Codex task started from Claude Code shows up as a rollout
 * here AND as a tool_result in the Claude conversation. Claude tool_results are
 * never indexed (see claude-formatter.ts), so the rollout is the only source.
 */

import { createReadStream } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { join, basename } from "node:path";
import { homedir } from "node:os";
import { createInterface } from "node:readline";
import type {
  ListSessionsOptions,
  ParsedSession,
  ReadSessionOptions,
  SessionProvider,
  SessionSummary,
} from "./types.js";
import { codexSessionTitle, parseCodexRollout } from "./codex-formatter.js";
import { buildIndexableText, buildUserText } from "./formatter.js";
import {
  pruneSessionCache,
  withSessionCache,
  withoutIndexableText,
  type FileStamp,
} from "./session-cache.js";

// ─── Configuration ───────────────────────────────────────────────────────────

export function resolveCodexHome(): string {
  const override = process.env["CODEX_HOME"];
  return override && override.trim() ? override.trim() : join(homedir(), ".codex");
}

export function isCodexEnabled(): boolean {
  const v = (process.env["DEVPULSE_CODEX"] ?? "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

function normalizePath(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

/** Never equals a normalized path: an allowlist that was set but parses to nothing allows nothing. */
const ALLOW_NOTHING = "<none>";

/** Parsed allowlist; empty array means "no restriction" (variable unset or blank). Fails closed otherwise. */
export function codexWorkspaceAllowlist(): string[] {
  const raw = process.env["DEVPULSE_CODEX_WORKSPACES"] ?? "";
  const list = raw
    .split(/[;\n]/)
    .map((s) => normalizePath(s.trim()))
    .filter(Boolean);
  // ";" or "/" is a set-but-empty allowlist: allow nothing rather than everything
  if (list.length === 0 && /[^\s]/.test(raw)) return [ALLOW_NOTHING];
  return list;
}

/** Prefix match on a path boundary: `c:/p/app` matches `c:/p/app` and `c:/p/app/x`, not `c:/p/application`. */
export function isWorkspaceAllowed(cwd: string, allowlist = codexWorkspaceAllowlist()): boolean {
  if (allowlist.length === 0) return true;
  if (!cwd) return false;
  const p = normalizePath(cwd);
  return allowlist.some((a) => p === a || p.startsWith(a + "/"));
}

// ─── Discovery ───────────────────────────────────────────────────────────────

interface CodexFile {
  filePath: string;
  sessionId: string;
  mtime: Date;
  stamp: FileStamp;
}

const UUID_TAIL_RE =
  /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

async function walk(dir: string, out: string[]): Promise<void> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  await Promise.all(
    entries.map(async (e) => {
      const p = join(dir, e.name);
      if (e.isDirectory()) await walk(p, out);
      else if (e.isFile() && e.name.startsWith("rollout-") && e.name.endsWith(".jsonl")) out.push(p);
    }),
  );
}

async function discoverFiles(): Promise<CodexFile[]> {
  const home = resolveCodexHome();
  const paths: string[] = [];
  await Promise.all([
    walk(join(home, "sessions"), paths),
    walk(join(home, "archived_sessions"), paths),
  ]);
  const results: CodexFile[] = [];
  await Promise.all(
    paths.map(async (filePath) => {
      try {
        const info = await stat(filePath);
        const name = basename(filePath);
        results.push({
          filePath,
          sessionId: UUID_TAIL_RE.exec(name)?.[1] ?? name.replace(/\.jsonl$/, ""),
          mtime: info.mtime,
          stamp: { mtimeMs: info.mtimeMs, size: info.size },
        });
      } catch {
        // unreadable file
      }
    }),
  );
  return results;
}

/** cwd from the first line (session_meta) only — used to enforce the allowlist before a full parse. */
async function readFirstLineCwd(filePath: string): Promise<string> {
  const stream = createReadStream(filePath, { encoding: "utf8", highWaterMark: 256 * 1024 });
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      if (!line.trim()) continue;
      try {
        const rec = JSON.parse(line) as { payload?: { cwd?: unknown } };
        return typeof rec.payload?.cwd === "string" ? rec.payload.cwd : "";
      } catch {
        return "";
      }
    }
  } catch {
    // unreadable
  } finally {
    rl.close();
    stream.destroy();
  }
  return "";
}

// ─── Provider ────────────────────────────────────────────────────────────────

function workspaceNameFor(cwd: string): string {
  return basename(cwd.replace(/[\\/]+$/, "")) || "codex";
}

function matchesWorkspace(filter: string | undefined, name: string, path: string): boolean {
  if (!filter) return true;
  const needle = normalizePath(filter);
  if (normalizePath(path).includes(needle)) return true;
  const last = needle.split("/").filter(Boolean).pop() ?? needle;
  return name.toLowerCase().includes(last);
}

export const codexProvider: SessionProvider = {
  source: "codex",
  label: "Codex",

  async isAvailable(): Promise<boolean> {
    if (!isCodexEnabled()) return false;
    try {
      await readdir(join(resolveCodexHome(), "sessions"));
      return true;
    } catch {
      return false;
    }
  },

  async listSessions(opts: ListSessionsOptions = {}): Promise<SessionSummary[]> {
    if (!isCodexEnabled()) return [];
    const allowlist = codexWorkspaceAllowlist();
    const files = await discoverFiles();
    const summaries: SessionSummary[] = [];

    await Promise.all(
      files.map(async ({ filePath, sessionId, mtime, stamp }) => {
        if (allowlist.length > 0) {
          const cwd = await readFirstLineCwd(filePath);
          if (!isWorkspaceAllowed(cwd, allowlist)) return;
        }

        const summary = await withSessionCache("codex", filePath, stamp, async () => {
          let text: string;
          try {
            text = await readFile(filePath, "utf8");
          } catch {
            return undefined;
          }
          let parsed;
          try {
            parsed = parseCodexRollout(text);
          } catch (err) {
            console.warn(`[chat-mcp] Failed to parse Codex session ${sessionId}:`, (err as Error).message);
            return undefined;
          }
          if (!parsed) return undefined;

          const { meta, turns } = parsed;
          const workspacePath = meta.cwd;
          let indexableText: string | undefined;
          let userText: string | undefined;
          try {
            indexableText = buildIndexableText(turns);
            userText = buildUserText(turns);
          } catch {
            // one bad session must not break the index
          }
          return {
            id: meta.id || sessionId,
            source: "codex",
            title: codexSessionTitle(turns),
            workspace: workspaceNameFor(workspacePath),
            workspacePath,
            creationDate: parsed.creationDate,
            lastModified: mtime.toISOString(),
            messageCount: turns.length,
            totalChars: turns.reduce((a, t) => a + t.userMessage.length + t.aiResponse.length, 0),
            indexableText,
            userText,
            ...(meta.originator || meta.source ? { client: meta.originator || meta.source } : {}),
            ...(parsed.model ? { model: parsed.model } : {}),
            ...(parsed.effort ? { effort: parsed.effort } : {}),
            ...(meta.parentId ? { parentId: meta.parentId } : {}),
            ...(meta.gitBranch ? { gitBranch: meta.gitBranch } : {}),
            ...(meta.gitRepo ? { gitRepo: meta.gitRepo } : {}),
          } satisfies SessionSummary;
        });
        if (!summary) return;
        // Defence in depth: the cached cwd must satisfy the allowlist too
        if (!isWorkspaceAllowed(summary.workspacePath, allowlist)) return;
        if (!matchesWorkspace(opts.workspaceFilter, summary.workspace, summary.workspacePath)) return;
        summaries.push(opts.includeIndexableText ? summary : withoutIndexableText(summary));
      }),
    );

    if (!opts.workspaceFilter && allowlist.length === 0) void pruneSessionCache("codex");

    const since = opts.since ? new Date(opts.since).getTime() : undefined;
    const until = opts.until ? new Date(opts.until).getTime() : undefined;
    let filtered = summaries.filter((s) => {
      const t = new Date(s.lastModified).getTime();
      if (since !== undefined && t < since) return false;
      if (until !== undefined && t > until) return false;
      return true;
    });
    filtered.sort((a, b) => {
      const diff = new Date(b.lastModified).getTime() - new Date(a.lastModified).getTime();
      return opts.sort === "oldest" ? -diff : diff;
    });
    const offset = opts.offset ?? 0;
    if (offset > 0) filtered = filtered.slice(offset);
    if (opts.limit !== undefined) filtered = filtered.slice(0, opts.limit);
    return filtered;
  },

  async readSession(sessionId: string, opts: ReadSessionOptions = {}): Promise<ParsedSession | undefined> {
    if (!isCodexEnabled()) return undefined;
    const match = (await discoverFiles()).find((f) => f.sessionId === sessionId);
    if (!match) return undefined;
    if (!isWorkspaceAllowed(await readFirstLineCwd(match.filePath))) return undefined;

    let text: string;
    try {
      text = await readFile(match.filePath, "utf8");
    } catch {
      return undefined;
    }
    let parsed: ReturnType<typeof parseCodexRollout>;
    try {
      parsed = parseCodexRollout(text);
    } catch {
      return undefined;
    }
    if (!parsed) return undefined;
    // Same defence in depth as listSessions: the parsed cwd must satisfy the allowlist too
    if (!isWorkspaceAllowed(parsed.meta.cwd)) return undefined;

    let turns = parsed.turns;
    if (opts.fromTurn !== undefined || opts.toTurn !== undefined) {
      const from = opts.fromTurn ?? 0;
      const to = opts.toTurn !== undefined ? opts.toTurn + 1 : turns.length;
      turns = turns.slice(from, to);
    } else if (opts.firstTurns !== undefined) {
      turns = turns.slice(0, opts.firstTurns);
    } else if (opts.lastTurns !== undefined) {
      turns = turns.slice(-opts.lastTurns);
    } else if (opts.page !== undefined && opts.pageSize !== undefined) {
      const start = opts.page * opts.pageSize;
      turns = turns.slice(start, start + opts.pageSize);
    }

    return {
      id: sessionId,
      source: "codex",
      title: codexSessionTitle(parsed.turns),
      workspace: workspaceNameFor(parsed.meta.cwd),
      workspacePath: parsed.meta.cwd,
      creationDate: parsed.creationDate,
      lastModified: match.mtime.toISOString(),
      responderUsername: "Codex",
      turns,
    };
  },
};
