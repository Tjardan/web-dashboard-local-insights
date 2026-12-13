/**
 * Registry of chat sources.
 *
 * Adding a third assistant means writing a SessionProvider and listing it here;
 * nothing else in the package needs to know it exists.
 */

import type { ChatSource, SessionProvider } from "./types.js";
import { copilotProvider } from "./storage.js";
import { claudeProvider } from "./claude-storage.js";
import { codexProvider } from "./codex-storage.js";

export const PROVIDERS: readonly SessionProvider[] = [
  copilotProvider,
  claudeProvider,
  // Opt-in (DEVPULSE_CODEX=1): reports itself unavailable and lists nothing otherwise
  codexProvider,
];

/**
 * Optional server-wide source limit: DEVPULSE_SOURCES=codex (comma list). Lets a
 * project run its own DevPulse server that exposes only, say, its Codex sessions,
 * next to the user's general server. Unset or blank: every source.
 */
export function allowedSources(): Set<string> | null {
  const raw = (process.env["DEVPULSE_SOURCES"] ?? "").trim();
  if (!raw) return null;
  return new Set(raw.split(/[,;\s]+/).map((s) => s.trim().toLowerCase()).filter(Boolean));
}

export function getProvider(source: ChatSource): SessionProvider | undefined {
  const allowed = allowedSources();
  if (allowed && !allowed.has(source)) return undefined;
  return PROVIDERS.find((p) => p.source === source);
}

/**
 * Resolve a source selector to the providers to query.
 * "all" (or nothing) means every source that has readable sessions here, so a
 * machine without Claude Code installed simply returns Copilot results.
 */
export async function resolveProviders(
  source?: ChatSource | "all",
): Promise<SessionProvider[]> {
  if (source && source !== "all") {
    const p = getProvider(source);
    return p ? [p] : [];
  }
  const allowed = allowedSources();
  const available = await Promise.all(
    PROVIDERS.filter((p) => !allowed || allowed.has(p.source)).map(async (p) =>
      (await p.isAvailable()) ? p : null,
    ),
  );
  return available.filter((p): p is SessionProvider => p !== null);
}
