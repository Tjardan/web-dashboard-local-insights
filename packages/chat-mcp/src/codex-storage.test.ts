import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildRollout } from "./codex-fixtures.test-util.js";

let home: string;

async function put(date: string, id: string, opts: Parameters<typeof buildRollout>[0] = {}) {
  const dir = join(home, "sessions", ...date.split("-"));
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, `rollout-${date}T10-00-00-${id}.jsonl`),
    buildRollout({ ...opts, id }),
  );
}

async function load() {
  vi.resetModules();
  const search = await import("./search-tools.js");
  const codex = await import("./codex-storage.js");
  return { ...search, ...codex };
}

const ID1 = "01a27016-0000-7200-ac42-aaaaaaaaaaaa";
const ID2 = "01a27016-0000-7200-ac42-bbbbbbbbbbbb";

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "devpulse-codex-test-"));
  process.env["CODEX_HOME"] = home;
  process.env["DEVPULSE_SESSION_CACHE"] = "0";
  process.env["CLAUDE_CONFIG_DIR"] = join(home, "no-claude");
  delete process.env["DEVPULSE_CODEX"];
  delete process.env["DEVPULSE_CODEX_WORKSPACES"];
});

afterEach(async () => {
  delete process.env["CODEX_HOME"];
  delete process.env["DEVPULSE_CODEX"];
  delete process.env["DEVPULSE_CODEX_WORKSPACES"];
  delete process.env["DEVPULSE_SESSION_CACHE"];
  delete process.env["CLAUDE_CONFIG_DIR"];
  await rm(home, { recursive: true, force: true });
});

describe("codex provider opt-in", () => {
  it("is off by default: no availability, no sessions, no search results", async () => {
    await put("2026-12-13", ID1);
    const m = await load();
    expect(await m.codexProvider.isAvailable()).toBe(false);
    expect(await m.codexProvider.listSessions()).toEqual([]);
    expect(await m.codexProvider.readSession(ID1)).toBeUndefined();
    expect(await m.searchBM25({ query: "ontvangen", source: "codex" })).toEqual([]);
  });

  it("lists and finds sessions with DEVPULSE_CODEX=1, with metadata", async () => {
    process.env["DEVPULSE_CODEX"] = "1";
    await put("2026-12-13", ID1, { git: { branch: "feat/x" }, effort: "high" });
    const m = await load();
    expect(await m.codexProvider.isAvailable()).toBe(true);
    const res = await m.searchBM25({ query: "ontvangen", source: "codex" });
    expect(res).toHaveLength(1);
    expect(res[0]).toMatchObject({
      id: ID1, source: "codex", workspace: "astra-lab", client: "codex_exec",
      model: "gpt-6.3-astra", effort: "high", gitBranch: "feat/x",
    });
    const read = await m.codexProvider.readSession(ID1);
    expect(read?.turns[0].aiResponse).toBe("GPT-6 ontvangen");
  });

  it("applies the workspace allowlist (prefix, case-insensitive, path boundary)", async () => {
    process.env["DEVPULSE_CODEX"] = "1";
    process.env["DEVPULSE_CODEX_WORKSPACES"] = "c:\\projects\\beatshaper;C:\\Projects\\astra-lab";
    await put("2026-12-13", ID1, { cwd: "C:\\Projects\\astra-lab\\tests\\a" });
    await put("2026-12-13", ID2, { cwd: "C:\\Projects\\astra-lab-private" });
    const m = await load();
    const list = await m.codexProvider.listSessions();
    expect(list.map((s) => s.id)).toEqual([ID1]);
    expect(await m.codexProvider.readSession(ID2)).toBeUndefined();
    expect(m.isWorkspaceAllowed("C:\\Projects\\BeatShaper", ["c:/projects/beatshaper"])).toBe(true);
    expect(m.isWorkspaceAllowed("", ["c:/x"])).toBe(false);
  });

  it("fails closed when the allowlist is set but parses to nothing", async () => {
    process.env["DEVPULSE_CODEX"] = "1";
    await put("2026-12-13", ID1, { cwd: "C:\\Projects\\astra-lab\\tests\\a" });
    for (const v of [";", "/", " ; "]) {
      process.env["DEVPULSE_CODEX_WORKSPACES"] = v;
      const m = await load();
      expect(await m.codexProvider.listSessions()).toEqual([]);
    }
    process.env["DEVPULSE_CODEX_WORKSPACES"] = "  ";
    const m = await load();
    expect((await m.codexProvider.listSessions()).map((s) => s.id)).toEqual([ID1]);
  });

  it("supports searching only the user's own messages", async () => {
    process.env["DEVPULSE_CODEX"] = "1";
    await put("2026-12-13", ID1, { turns: [{ user: "vraag over kaas", assistant: "conclusie zeppelin" }] });
    const m = await load();
    expect(await m.searchBM25({ query: "zeppelin", source: "codex" })).toHaveLength(1);
    expect(await m.searchBM25({ query: "zeppelin", source: "codex", role: "user" })).toHaveLength(0);
    expect(await m.searchBM25({ query: "kaas", source: "codex", role: "user" })).toHaveLength(1);
  });

  it("filters on model and until", async () => {
    process.env["DEVPULSE_CODEX"] = "1";
    await put("2026-12-13", ID1, { model: "gpt-6.3-astra" });
    const m = await load();
    expect(await m.searchBM25({ query: "ontvangen", source: "codex", model: "ASTRA" })).toHaveLength(1);
    expect(await m.searchBM25({ query: "ontvangen", source: "codex", model: "other" })).toHaveLength(0);
    expect(await m.searchBM25({ query: "ontvangen", source: "codex", until: "2000-01-01" })).toHaveLength(0);
    // a date-only until includes that whole day
    const day = (await m.searchBM25({ query: "ontvangen", source: "codex" }))[0]!.lastModified.slice(0, 10);
    expect(await m.searchBM25({ query: "ontvangen", source: "codex", until: day })).toHaveLength(1);
  });

  it("filters on client, sessionId and parentSessionId", async () => {
    process.env["DEVPULSE_CODEX"] = "1";
    await put("2026-12-13", ID1, { originator: "codex_exec" });
    await put("2026-12-13", ID2, { originator: "beatshaper_astra", parent: ID1 });
    const m = await load();
    const ids = async (p: Record<string, string>) =>
      (await m.searchBM25({ query: "ontvangen", source: "codex", ...p })).map((r) => r.id).sort();
    expect(await ids({})).toEqual([ID1, ID2].sort());
    expect(await ids({ client: "ASTRA" })).toEqual([ID2]);
    expect(await ids({ sessionId: ID1 })).toEqual([ID1]);
    expect(await ids({ parentSessionId: ID1 })).toEqual([ID2]);
    expect(await ids({ parentSessionId: ID2 })).toEqual([]);
  });

  it("skips a corrupt rollout without failing the listing", async () => {
    process.env["DEVPULSE_CODEX"] = "1";
    await put("2026-12-13", ID1);
    const dir = join(home, "sessions", "2026", "12", "13");
    await writeFile(join(dir, `rollout-x-${ID2}.jsonl`), "{{{ not json\n");
    const m = await load();
    expect((await m.codexProvider.listSessions()).map((s) => s.id)).toEqual([ID1]);
  });
});

describe("DEVPULSE_SOURCES", () => {
  afterEach(() => {
    delete process.env["DEVPULSE_SOURCES"];
  });

  it("limits the server to the listed sources", async () => {
    process.env["DEVPULSE_CODEX"] = "1";
    process.env["DEVPULSE_SOURCES"] = "codex";
    await put("2026-12-13", ID1);
    const m = await load();
    const prov = await import("./providers.js");
    expect((await prov.resolveProviders("all")).map((p) => p.source)).toEqual(["codex"]);
    expect(prov.getProvider("claude")).toBeUndefined();
    expect(await m.searchBM25({ query: "ontvangen" })).toHaveLength(1);
    expect(await m.searchBM25({ query: "ontvangen", source: "claude" })).toEqual([]);
  });
});
