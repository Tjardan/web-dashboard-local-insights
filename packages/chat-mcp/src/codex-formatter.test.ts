import { describe, it, expect } from "vitest";
import { parseCodexRollout, codexSessionTitle, stripCodexInjections } from "./codex-formatter.js";
import { buildIndexableText, buildUserText } from "./formatter.js";
import { buildRollout, SECRETS } from "./codex-fixtures.test-util.js";

describe("parseCodexRollout", () => {
  it("parses a basic exec session with metadata", () => {
    const p = parseCodexRollout(
      buildRollout({ git: { branch: "main", repository_url: "https://example.test/r.git" } }),
    )!;
    expect(p.meta.id).toBe("01a27016-5def-7200-ac42-acd9ac6bb5bb");
    expect(p.meta.originator).toBe("codex_exec");
    expect(p.meta.cwd).toBe("C:\\Projects\\astra-lab");
    expect(p.meta.gitBranch).toBe("main");
    expect(p.meta.gitRepo).toBe("https://example.test/r.git");
    expect(p.model).toBe("gpt-6.3-astra");
    expect(p.effort).toBe("medium");
    expect(p.turns).toHaveLength(1);
    expect(p.turns[0].userMessage).toBe("Noem de naam van je mode");
    expect(p.turns[0].aiResponse).toBe("GPT-6 ontvangen");
    expect(codexSessionTitle(p.turns)).toBe("Noem de naam van je mode");
  });

  it("never lets reasoning, developer, harness, tool or token data into the index", () => {
    const p = parseCodexRollout(buildRollout())!;
    const text = buildIndexableText(p.turns) + "\n" + buildUserText(p.turns);
    for (const s of SECRETS) expect(text).not.toContain(s);
    expect(JSON.stringify(p.turns)).not.toMatch(/SECRET/);
  });

  it("handles a delegated/plugin session with a spawn parent and app-server originator", () => {
    const p = parseCodexRollout(
      buildRollout({
        originator: "codex_app_server",
        source: { subagent: { thread_spawn: { parent_thread_id: "parent-1" } } },
      }),
    )!;
    expect(p.meta.originator).toBe("codex_app_server");
    expect(p.meta.source).toBe("subagent");
    expect(p.meta.parentId).toBe("parent-1");
  });

  it("reads an explicit fork parent", () => {
    expect(parseCodexRollout(buildRollout({ parent: "abc" }))!.meta.parentId).toBe("abc");
  });

  it("tolerates missing metadata", () => {
    const p = parseCodexRollout(buildRollout({ noMeta: true }))!;
    expect(p.meta.id).toBe("");
    expect(p.meta.cwd).toBe("");
    expect(p.turns).toHaveLength(1);
  });

  it("skips corrupt and half-written lines", () => {
    const good = buildRollout();
    const broken = good + '{"type":"response_item","payload":{"type":"message","role":"assis';
    const p = parseCodexRollout("garbage\n" + broken.replace("task_complete", "task_complete") + "\n")!;
    expect(p.skippedLines).toBe(2);
    expect(p.turns[0].aiResponse).toBe("GPT-6 ontvangen");
  });

  it("returns undefined for an empty or unusable file", () => {
    expect(parseCodexRollout("")).toBeUndefined();
    expect(parseCodexRollout("not json\n")).toBeUndefined();
  });

  it("falls back to event_msg messages for older rollouts", () => {
    const lines = [
      JSON.stringify({ type: "session_meta", payload: { id: "x", cwd: "/w" } }),
      JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "vraag één" } }),
      JSON.stringify({ type: "event_msg", payload: { type: "agent_message", message: "antwoord één" } }),
    ].join("\n");
    const p = parseCodexRollout(lines)!;
    expect(p.turns[0].userMessage).toBe("vraag één");
    expect(p.turns[0].aiResponse).toBe("antwoord één");
  });

  it("keeps Unicode and Dutch text intact", () => {
    const p = parseCodexRollout(
      buildRollout({ turns: [{ user: "Wat is één café — 日本語 🎵?", assistant: "Ça va, één antwoord ✓" }] }),
    )!;
    expect(p.turns[0].userMessage).toContain("日本語 🎵");
    expect(p.turns[0].aiResponse).toContain("één antwoord ✓");
  });

  it("stripCodexInjections removes harness blocks only", () => {
    expect(stripCodexInjections("<environment_context>x</environment_context> echte vraag")).toBe("echte vraag");
    expect(stripCodexInjections("# AGENTS.md instructions for x\nfoo")).toBe("");
    expect(
      stripCodexInjections('<image name=[Image #1] path="C:\\x\\a.png">\n</image>\n<audio name=[Audio #1] path="C:\\x\\b.wav">\n</audio>\nwat hoor je?'),
    ).toBe("wat hoor je?");
  });

  it("applies the existing truncation policy to a large session (newest part kept)", () => {
    const turns = Array.from({ length: 400 }, (_, i) => ({
      user: `vraag ${i} ` + "x".repeat(400),
      assistant: `antwoord ${i} ` + "y".repeat(400),
    }));
    const p = parseCodexRollout(buildRollout({ turns }))!;
    const text = buildIndexableText(p.turns);
    expect(text.length).toBeLessThanOrEqual(100_000);
    expect(text.startsWith("[…begin gekort voor index]")).toBe(true);
    expect(text).toContain("antwoord 399");
    expect(text).not.toContain("vraag 0 ");
  });
});
