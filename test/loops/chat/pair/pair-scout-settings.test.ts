import { afterEach, expect, it } from "vitest";
import { configSchema, pairScoutSchema, roleGroups, upkeepRoles } from "../../../../src/core/config.ts";
import { changedSettings, settingsPatch, settingsView } from "../../../../src/kernel/identity/settings-sections.ts";
import { runCommand } from "../../../../src/loops/chat/commands.ts";
import { createThread, getThread } from "../../../../src/kernel/agent/session/threads.ts";
import { runClass } from "../../../../src/kernel/agent/run/run-classes.ts";
import { isSearchAnswer } from "../../../../src/context/search/search-log.ts";
import { recallPurpose } from "../../../../src/context/memory/recall-stats.ts";
import { testApp } from "../../../helpers.ts";
import { one } from "../../../../src/core/db.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => { for (const app of apps.splice(0)) app.db.close(); });
it("defaults off and validates the two budgets and note limit", () => {
  expect(configSchema.parse({}).pairing.scout).toEqual({ enabled: false, deliver: "followup", budgetSeconds: 60, holdSeconds: 30, maxNotes: 3, channels: ["web", "lark-p2p"], members: false });
  for (const bad of [{ budgetSeconds: 9 }, { budgetSeconds: 601 }, { budgetSeconds: 10, holdSeconds: 11 }, { holdSeconds: -1 }, { maxNotes: 0 }, { maxNotes: 9 }, { channels: ["telegram"] }])
    expect(pairScoutSchema.safeParse(bad).success).toBe(false);
  expect(pairScoutSchema.parse({ budgetSeconds: 10, holdSeconds: 0 }).holdSeconds).toBe(0);
});
it("registers assistant settings and a separate upkeep role and policy category", () => {
  const before = configSchema.parse({});
  expect(settingsView(before, s => s === "assistant", false)).toHaveProperty("pairing.scout.enabled", false);
  const after = configSchema.parse(settingsPatch(before, { pairing: { scout: { enabled: true } } }));
  expect(changedSettings(before, after, s => s === "assistant", false)).toEqual({ assistant: ["pairing"] });
  expect(() => changedSettings(before, after, () => false, false)).toThrow("没有修改设置 pairing");
  expect(roleGroups.flatMap(g => g.roles).filter(r => r === "pair-scout")).toHaveLength(1);
  expect(upkeepRoles.has("pair-scout")).toBe(true);
  expect(recallPurpose("pair-scout")).toBe("upkeep");
  expect(runClass("pair-scout", "pair-scout")).toBe("pair");
  expect(runClass("pair-followup", "assistant")).toBe("chat");
  expect(isSearchAnswer("pair-scout")).toBe(false);
});
it.each(["web", "lark"])("handles conversation overrides through %s commands without an agent", async channel => {
  const app = await testApp(); apps.push(app);
  const thread = await createThread(app, { userId: "owner", spaceId: "personal", channel });
  const other = await createThread(app, { userId: "owner", spaceId: "personal", channel });
  const command = async (text: string) => runCommand(app, await getThread(app, thread.id), text, { text, channel, userId: "owner" });
  expect(await command("/pair")).toContain("关（跟随总设置）");
  expect(await command("/pair 帮查")).toContain("帮查 · 先发后补");
  expect((await getThread(app, other.id)).settings.pairing).toBeUndefined();
  expect(app.config.pairing.scout.enabled).toBe(false);
  expect(await command("/pair 查完再发")).toContain("查完再发");
  expect(await command("/pair 先发后补")).toContain("先发后补");
  app.config.pairing.scout.enabled = true;
  expect(await command("/pair 关")).toContain("关（会话设置）");
  expect(await command("/pair")).toContain("关（会话设置）");
  expect(await command("/pair 其他")).toContain("用法：/pair [");
  expect(await one(app.db, "select count(*) n from runs")).toEqual({ n: 0 });
});
