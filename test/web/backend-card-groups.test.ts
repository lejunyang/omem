import { describe, expect, it } from "vitest";
import { backendCardGroups } from "../../web/src/modules/agent/lib/backend-card-groups.ts";

const p = (id: string, source: string, transport = "acp") => ({ id, source, transport });

describe("general settings backend cards", () => {
  it("separates protocols on a shared key but keeps variants of each agent together", () => {
    const profiles = [p("codex-cli@demo", "key:demo", "codex-cli"), p("claude@demo", "key:demo"), p("codex@demo", "key:demo"), p("claude-cli@demo", "key:demo", "claude-cli")];
    const cards = backendCardGroups(profiles);
    expect(cards.map(c => [c.key, c.source, c.profiles.map(p => p.id), c.ownsUsage])).toEqual([
      ["key:demo|codex", "key:demo", ["codex@demo", "codex-cli@demo"], false],
      ["key:demo|claude", "key:demo", ["claude@demo", "claude-cli@demo"], true],
    ]);
    expect(cards.every(c => c.accountProfiles.length === 4)).toBe(true);
  });
  it("does not merge separate keys or split ordinary account variants", () => {
    const cards = backendCardGroups([p("codex@a", "key:a"), p("codex@b", "key:b"), p("claude-cli", "claude", "claude-cli"), p("claude", "claude")]);
    expect(cards.map(c => [c.key, c.profiles.map(p => p.id), c.ownsUsage])).toEqual([
      ["key:a|codex", ["codex@a"], true], ["key:b|codex", ["codex@b"], true], ["claude", ["claude", "claude-cli"], true],
    ]);
  });
});
