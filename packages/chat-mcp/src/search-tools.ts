/**
 * DevPulse Search MCP tools.
 *
 * Backs the two tools exposed by mcp-server.ts:
 *
 *   devpulse_search        → searchBM25()
 *     BM25+ lexical search over all chat sessions, optionally filtered by
 *     workspace. Fast, no API key required.
 *
 *   devpulse_index_status  → getIndexStatus()
 *     Index stats. Builds the index first, so it never reports "unavailable"
 *     for an index that a search would have built anyway.
 *
 * The index is built lazily and rebuilt whenever it is older than
 * INDEX_TTL_MS — both entry points go through ensureIndex(), so a search
 * always returns current data regardless of what the cache held before.
 *
 * Usage from MCP host (VS Code mcp config):
 *   {
 *     "name": "devpulse",
 *     "command": "node",
 *     "args": ["packages/chat-mcp/dist/mcp-server.js"],
 *     "cwd": "<workspace>"
 *   }
 */

import { BM25Index, type BM25Document } from "./bm25.js";
import { PROVIDERS, resolveProviders } from "./providers.js";
import { extractSnippet } from "./formatter.js";
import type { ChatSource } from "./types.js";

/** Which chat sources to search. "all" covers every source present on this machine. */
export type SourceSelector = ChatSource | "all";

// ─── In-memory index (per source+workspace filter, rebuilt on TTL expiry) ────

interface IndexedEntry {
  /** Source-local session ID, as the provider's readSession() expects it */
  id: string;
  source: ChatSource;
  workspacePath: string;
  workspaceName: string;
  title: string;
  creationDate: string;
  lastModified: string;
  messageCount: number;
  /** Stripped turn content (user messages + AI answers, no thinking/tool calls) for BM25 + snippet extraction */
  text: string;
  /** Codex-only metadata, absent for other sources */
  client?: string;
  model?: string;
  effort?: string;
  parentId?: string;
  gitBranch?: string;
  gitRepo?: string;
}

/** Which messages to search: "any" (default) = user + assistant, "user" = only the user's own messages. */
export type RoleSelector = "any" | "user";

interface IndexCache {
  entries: IndexedEntry[];
  bm25: BM25Index;
  indexedAt: Date;
}

/**
 * Session IDs are only unique within a source, so the BM25 document key
 * combines the two. Without this a Claude and a Copilot session that happened
 * to share an ID would silently overwrite each other in the index.
 */
function docId(e: { source: ChatSource; id: string }): string {
  return `${e.source}:${e.id}`;
}

/**
 * Separate index cache per source + workspace filter.
 * Key "<source>|<filter>"; an empty filter means all workspaces. This keeps a
 * filtered search from reusing an unfiltered index, and a single-source search
 * from reusing a combined one.
 */
const indexCaches = new Map<string, IndexCache>();
const INDEX_TTL_MS = 5 * 60 * 1000; // 5 minutes

async function ensureIndex(
  workspaceFilter?: string,
  source: SourceSelector = "all",
  role: RoleSelector = "any",
): Promise<IndexCache> {
  const key = `${source}|${role}|${workspaceFilter?.trim().toLowerCase() ?? ""}`;
  const now = new Date();
  const cached = indexCaches.get(key);
  if (cached && now.getTime() - cached.indexedAt.getTime() < INDEX_TTL_MS) {
    return cached;
  }

  const providers = await resolveProviders(source);
  const perProvider = await Promise.all(
    providers.map((p) =>
      p.listSessions({
        workspaceFilter,
        sort: "newest",
        includeIndexableText: true,
      }),
    ),
  );

  const entries: IndexedEntry[] = perProvider.flat().map((s) => ({
    id: s.id,
    source: s.source,
    workspacePath: s.workspacePath,
    workspaceName: s.workspace,
    title: s.title,
    creationDate: s.creationDate,
    lastModified: s.lastModified,
    messageCount: s.messageCount,
    text: (role === "user" ? s.userText : s.indexableText) ?? s.title,
    ...(s.client ? { client: s.client } : {}),
    ...(s.model ? { model: s.model } : {}),
    ...(s.effort ? { effort: s.effort } : {}),
    ...(s.parentId ? { parentId: s.parentId } : {}),
    ...(s.gitBranch ? { gitBranch: s.gitBranch } : {}),
    ...(s.gitRepo ? { gitRepo: s.gitRepo } : {}),
  }));

  // Merging two providers loses the per-provider ordering, so sort again.
  entries.sort((a, b) => b.lastModified.localeCompare(a.lastModified));

  const docs: BM25Document[] = entries.map((e) => ({
    id: docId(e),
    fields: [
      { text: e.title, weight: 3 },
      { text: e.workspaceName, weight: 2 },
      { text: e.text, weight: 1 },
    ],
  }));

  const idx = new BM25Index();
  idx.buildFromDocuments(docs);

  const cache: IndexCache = { entries, bm25: idx, indexedAt: now };
  indexCaches.set(key, cache);
  return cache;
}

// ─── Tool: devpulse_search ───────────────────────────────────────────────────

export interface SearchBM25Params {
  query: string;
  workspaceFilter?: string;
  topK?: number;
  since?: string;
  /** ISO-8601 date — only include sessions modified before this date */
  until?: string;
  /** Case-insensitive substring of the model name (only sessions that record a model, i.e. Codex) */
  model?: string;
  /** Case-insensitive part of the client that started the session (Codex originator, e.g. codex_exec) */
  client?: string;
  /** Exact session id (within any source) */
  sessionId?: string;
  /** Exact parent session id: sessions forked from or spawned by that session (Codex) */
  parentSessionId?: string;
  /** "user" searches only the user's own messages; default "any" */
  role?: RoleSelector;
  /** Which chat source to search. Default "all". */
  source?: SourceSelector;
  /** When true, include the session's indexable text (all turns, thinking and tool calls stripped) in each result */
  includeContent?: boolean;
  /** Max chars of content to include per session (default 8000) */
  contentMaxChars?: number;
}

export interface SearchBM25Result {
  /** Session ID within its source — pass together with `source` to read it back */
  id: string;
  source: ChatSource;
  score: number;
  title: string;
  workspace: string;
  workspacePath: string;
  creationDate: string;
  lastModified: string;
  messageCount: number;
  /** Codex-only metadata, present when known */
  client?: string;
  model?: string;
  effort?: string;
  parentId?: string;
  gitBranch?: string;
  gitRepo?: string;
  snippet?: string;
  /** Session content — only present when includeContent=true */
  content?: string;
}

export async function searchBM25(
  params: SearchBM25Params,
): Promise<SearchBM25Result[]> {
  const cache = await ensureIndex(params.workspaceFilter, params.source, params.role);

  const topK = params.topK ?? 6;
  const contentMaxChars = params.contentMaxChars ?? 8000;

  // When a date filter is active, retrieve a wider candidate set: the filter is
  // applied per result, so slicing to topK first would let older-but-higher-scoring
  // sessions crowd out the matches that actually fall inside the window.
  const filtered = !!(
    params.since || params.until || params.model || params.client || params.sessionId || params.parentSessionId
  );
  // An exact id lookup must not depend on the BM25 rank of that session: search every document.
  const exactId = !!(params.sessionId || params.parentSessionId);
  const candidateK = exactId ? cache.entries.length : filtered ? Math.max(topK * 5, 50) : topK;
  const results = cache.bm25.search(params.query, candidateK);

  const enriched: SearchBM25Result[] = [];

  for (const r of results) {
    if (enriched.length >= topK) break;

    const entry = cache.entries.find((e) => docId(e) === r.id);
    if (!entry) continue;

    // Optional date filter
    const t = new Date(entry.lastModified).getTime();
    if (params.since) {
      const s = new Date(params.since).getTime();
      if (!Number.isNaN(s) ? t < s : entry.lastModified < params.since) continue;
    }
    if (params.until) {
      // A date-only value (2026-12-01) includes that whole day; an unparsable value is ignored.
      let u = new Date(params.until).getTime();
      if (/^\d{4}-\d{2}-\d{2}$/.test(params.until.trim())) u += 24 * 60 * 60 * 1000 - 1;
      if (!Number.isNaN(u) && t > u) continue;
    }
    if (params.model && !(entry.model ?? "").toLowerCase().includes(params.model.toLowerCase())) continue;
    if (params.client && !(entry.client ?? "").toLowerCase().includes(params.client.toLowerCase())) continue;
    if (params.sessionId && entry.id !== params.sessionId.trim()) continue;
    if (params.parentSessionId && entry.parentId !== params.parentSessionId.trim()) continue;

    enriched.push({
      id: entry.id,
      source: entry.source,
      score: r.score,
      title: entry.title,
      workspace: entry.workspaceName,
      workspacePath: entry.workspacePath,
      creationDate: entry.creationDate,
      lastModified: entry.lastModified,
      messageCount: entry.messageCount,
      ...(entry.client ? { client: entry.client } : {}),
      ...(entry.model ? { model: entry.model } : {}),
      ...(entry.effort ? { effort: entry.effort } : {}),
      ...(entry.parentId ? { parentId: entry.parentId } : {}),
      ...(entry.gitBranch ? { gitBranch: entry.gitBranch } : {}),
      ...(entry.gitRepo ? { gitRepo: entry.gitRepo } : {}),
      snippet:
        entry.text !== entry.title
          ? extractSnippet(entry.text, params.query, 160)
          : undefined,
      content:
        params.includeContent && entry.text !== entry.title
          ? entry.text.slice(0, contentMaxChars)
          : undefined,
    });
  }

  return enriched;
}

// ─── Tool: devpulse_index_status ─────────────────────────────────────────────

export interface IndexStatusResult {
  /** Number of indexed chat sessions across all sources */
  docCount: number;
  /** Number of distinct workspaces those sessions came from */
  workspaceCount: number;
  /** When this index was built (ISO-8601) */
  indexedAt: string;
  /** lastModified of the most recently touched session on disk (ISO-8601), or null when empty */
  newestSessionAt: string | null;
  /** Per-source breakdown; a source with no readable sessions is absent */
  sources: Array<{
    source: ChatSource;
    label: string;
    docCount: number;
    newestSessionAt: string | null;
  }>;
}

/**
 * Report on the global (unfiltered) index, building it first when needed.
 *
 * Deliberately does NOT report cache age as staleness. The index is lazily
 * built per process and rebuilt on TTL expiry by ensureIndex(), so a cold or
 * expired cache says nothing about the data — it only means no search has run
 * yet in this process. Reporting that as "stale"/"unavailable" was misleading:
 * callers saw a warning while searches returned fully current results.
 *
 * After the await below the index is current by construction, so the numbers
 * describe the data rather than the cache.
 */
export async function getIndexStatus(): Promise<IndexStatusResult> {
  const cache = await ensureIndex();

  // entries are sorted newest-first in ensureIndex()
  const newestSessionAt = cache.entries[0]?.lastModified ?? null;

  const sources = PROVIDERS.map((p) => {
    const own = cache.entries.filter((e) => e.source === p.source);
    return {
      source: p.source,
      label: p.label,
      docCount: own.length,
      newestSessionAt: own[0]?.lastModified ?? null,
    };
  }).filter((s) => s.docCount > 0);

  return {
    docCount: cache.bm25.size,
    workspaceCount: new Set(cache.entries.map((e) => e.workspacePath)).size,
    indexedAt: cache.indexedAt.toISOString(),
    newestSessionAt,
    sources,
  };
}
