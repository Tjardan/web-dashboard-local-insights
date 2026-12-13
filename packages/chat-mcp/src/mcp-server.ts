#!/usr/bin/env node
/**
 * DevPulse MCP Server (stdio transport).
 *
 * Exposes search and AI tools to VS Code Copilot via the Model Context Protocol.
 *
 * Add to VS Code settings (mcp.json or .vscode/mcp.json):
 * {
 *   "servers": {
 *     "devpulse": {
 *       "type": "stdio",
 *       "command": "node",
 *       "args": ["${workspaceFolder}/packages/chat-mcp/dist/mcp-server.js"]
 *     }
 *   }
 * }
 *
 * Tools exposed:
 *   devpulse_search         — BM25 lexical search over chats (with optional full content)
 *   devpulse_index_status   — Index statistics
 *
 * Protocol: JSON-RPC 2.0 over stdin/stdout (MCP spec).
 */

import {
  searchBM25,
  getIndexStatus,
  type SourceSelector,
  type RoleSelector,
} from "./search-tools.js";

// ─── Token estimation ──────────────────────────────────────────────────────────

/**
 * Rough token estimate: 1 token ≈ 4 characters (works well for mixed Dutch/English/code).
 * Not exact — use for context-window budgeting only.
 */
function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

// ─── JSON-RPC types ────────────────────────────────────────────────────────────

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: string | number | null;
  method: string;
  params?: unknown;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

function respond(id: string | number | null, result: unknown): void {
  const response: JsonRpcResponse = { jsonrpc: "2.0", id, result };
  process.stdout.write(JSON.stringify(response) + "\n");
}

function respondError(
  id: string | number | null,
  code: number,
  message: string,
): void {
  const response: JsonRpcResponse = {
    jsonrpc: "2.0",
    id,
    error: { code, message },
  };
  process.stdout.write(JSON.stringify(response) + "\n");
}

// ─── MCP capability definitions ───────────────────────────────────────────────

const SERVER_INFO = {
  name: "devpulse",
  version: "1.0.0",
};

const TOOLS = [
  {
    name: "devpulse_search",
    description:
      "USE THIS TOOL to search through local AI chat history — VS Code Copilot, Claude Code and (when the user enabled it with DEVPULSE_CODEX=1) OpenAI Codex sessions. BM25+ lexical search — no API key or token required. Returns the top matching chat sessions with title, date, workspace, source, relevance score and optional full session content. Use this whenever the user asks about past chats, previous bugs, decisions, solutions or anything from chat history. For analysis or summarisation, set includeContent=true so the calling LLM can work directly with session content — no separate AI call needed.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Search query (Dutch or English)",
        },
        workspaceFilter: {
          type: "string",
          description: "Filter by workspace name or path (optional)",
        },
        topK: {
          type: "number",
          description: "Maximum results to return (default 6)",
        },
        since: {
          type: "string",
          description:
            "ISO-8601 date — only include sessions modified after this date (optional)",
        },
        source: {
          type: "string",
          enum: ["all", "copilot", "claude", "codex"],
          description:
            "Which chat history to search: 'copilot' for VS Code Copilot, 'claude' for Claude Code, 'codex' for OpenAI Codex (opt-in, DEVPULSE_CODEX=1), 'all' for every available source (default). A source with no sessions on this machine is skipped.",
        },
        until: {
          type: "string",
          description:
            "ISO-8601 date or date-time — only include sessions last modified on or before it; a date alone includes that whole day (optional)",
        },
        model: {
          type: "string",
          description:
            "Case-insensitive part of a model name; only sessions that record their model (Codex) can match (optional)",
        },
        client: {
          type: "string",
          description:
            "Case-insensitive part of the client that started the session, e.g. 'codex_exec' or an app-server client name (Codex only, optional)",
        },
        sessionId: {
          type: "string",
          description: "Exact session id; returns that session if it matches the query (optional)",
        },
        parentSessionId: {
          type: "string",
          description:
            "Exact parent session id: only sessions forked from or delegated by that session (Codex only, optional)",
        },
        role: {
          type: "string",
          enum: ["any", "user"],
          description:
            "'user' searches only the user's own messages (to separate what the user said from model conclusions); 'any' (default) searches user and assistant text. Session titles still count in both modes.",
        },
        includeContent: {
          type: "boolean",
          description:
            "When true, include the session content in each result: all turns of the conversation, with thinking blocks and tool calls stripped out. Use this when you need to analyse or summarise what was discussed. The calling LLM handles the analysis — no token required.",
        },
        contentMaxChars: {
          type: "number",
          description:
            "Max characters of content to include per session when includeContent=true (default 8000)",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "devpulse_index_status",
    description:
      "Returns search index statistics: number of indexed sessions, number of workspaces, when the index was built, and the timestamp of the most recently modified session. The index is built on demand and refreshed by every search, so these numbers always describe current data — there is no stale or unavailable state to act on.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
];

// ─── Request routing ───────────────────────────────────────────────────────────

async function handleRequest(req: JsonRpcRequest): Promise<void> {
  const { id, method, params } = req;

  switch (method) {
    case "initialize": {
      respond(id, {
        protocolVersion: "2024-11-05",
        serverInfo: SERVER_INFO,
        capabilities: { tools: {} },
      });
      return;
    }

    case "notifications/initialized": {
      // No response needed for notifications
      return;
    }

    case "tools/list": {
      respond(id, { tools: TOOLS });
      return;
    }

    case "tools/call": {
      const { name, arguments: args } = params as {
        name: string;
        arguments: Record<string, unknown>;
      };

      try {
        switch (name) {
          case "devpulse_search": {
            const results = await searchBM25({
              query: String(args["query"] ?? ""),
              workspaceFilter: args["workspaceFilter"] as string | undefined,
              topK: args["topK"] as number | undefined,
              since: args["since"] as string | undefined,
              until: args["until"] as string | undefined,
              model: args["model"] as string | undefined,
              client: args["client"] as string | undefined,
              sessionId: args["sessionId"] as string | undefined,
              parentSessionId: args["parentSessionId"] as string | undefined,
              role: args["role"] as RoleSelector | undefined,
              source: args["source"] as SourceSelector | undefined,
              includeContent: args["includeContent"] as boolean | undefined,
              contentMaxChars: args["contentMaxChars"] as number | undefined,
            });
            const resultsJson = JSON.stringify(results, null, 2);
            const searchOutput = JSON.stringify(
              {
                _meta: {
                  resultCount: results.length,
                  chars: resultsJson.length,
                  tokenEstimate: estimateTokens(resultsJson),
                },
                results,
              },
              null,
              2,
            );
            respond(id, {
              content: [{ type: "text", text: searchOutput }],
            });
            return;
          }

          case "devpulse_index_status": {
            const status = await getIndexStatus();
            const statusJson = JSON.stringify(status, null, 2);
            const statusOutput = JSON.stringify(
              {
                _meta: {
                  chars: statusJson.length,
                  tokenEstimate: estimateTokens(statusJson),
                },
                ...status,
              },
              null,
              2,
            );
            respond(id, {
              content: [{ type: "text", text: statusOutput }],
            });
            return;
          }

          default:
            respondError(id, -32601, `Unknown tool: ${name}`);
        }
      } catch (err) {
        respondError(
          id,
          -32000,
          err instanceof Error ? err.message : String(err),
        );
      }
      return;
    }

    default:
      respondError(id, -32601, `Method not found: ${method}`);
  }
}

// ─── stdio transport ───────────────────────────────────────────────────────────

let buffer = "";

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  const lines = buffer.split("\n");
  buffer = lines.pop() ?? "";

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const req = JSON.parse(trimmed) as JsonRpcRequest;
      void handleRequest(req);
    } catch {
      respondError(null, -32700, "Parse error");
    }
  }
});

process.stdin.on("end", () => process.exit(0));
process.on("SIGTERM", () => process.exit(0));
process.on("SIGINT", () => process.exit(0));
