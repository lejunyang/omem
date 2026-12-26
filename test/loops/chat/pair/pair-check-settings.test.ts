import { afterEach, expect, it } from "vitest";
import { configSchema, pairCheckSchema } from "../../../../src/core/config.ts";
import { settingsPatch } from "../../../../src/kernel/identity/settings-sections.ts";
import { runCommand } from "../../../../src/loops/chat/commands.ts";
import { createThread, getThread } from "../../../../src/kernel/agent/session/threads.ts";
import { testApp } from "../../../helpers.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => { for (const app of apps.splice(0)) app.db.close(); });
it("defaults checks off and validates budgets, length and channels", () => {
  expect(configSchema.parse({}).pairing).toMatchObject({ preset: "off", check: {
    enabled: false, deliver: "followup", budgetSeconds: 45, holdSeconds: 45, minAnswerChars: 80,
    channels: ["web", "lark-p2p"], members: false,
  } });
  for (const bad of [{ budgetSeconds: 9 }, { budgetSeconds: 601 }, { holdSeconds: -1 },
    { budgetSeconds: 10, holdSeconds: 11 }, { minAnswerChars: -1 }, { channels: ["cli"] }])
    expect(pairCheckSchema.safeParse(bad).success).toBe(false);
});
it.each([[false, false, "off"], [true, false, "frugal"], [true, true, "steady"], [false, true, "custom"]])(
  "infers equivalent legacy preset %s/%s", (scout, check, preset) => {
    expect(configSchema.parse({ pairing: { scout: { enabled: scout }, check: { enabled: check } } }).pairing)
      .toMatchObject({ preset, scout: { enabled: scout }, check: { enabled: check } });
  });
it("explicit presets win conflicting switches; switch-only saves infer and retain details", () => {
  const base = configSchema.parse({ pairing: { preset: "steady", scout: { maxNotes: 5 }, check: { minAnswerChars: 100 } } });
  const save = (body: unknown) => configSchema.parse(settingsPatch(base, body)).pairing;
  expect(save({ pairing: { preset: "off", scout: { enabled: true }, check: { enabled: true } } }))
    .toMatchObject({ preset: "off", scout: { enabled: false }, check: { enabled: false, minAnswerChars: 100 } });
  expect(save({ pairing: { check: { enabled: false } } }))
    .toMatchObject({ preset: "frugal", scout: { enabled: true, maxNotes: 5 }, check: { enabled: false } });
  expect(save({ pairing: { check: { minAnswerChars: 200 } } }).preset).toBe("steady");
  expect(save({ pairing: { ...base.pairing, check: { ...base.pairing.check, enabled: false } } }).preset).toBe("frugal");
  expect(save({ pairing: { preset: "custom", scout: { enabled: false } } }))
    .toMatchObject({ preset: "custom", scout: { enabled: false }, check: { enabled: true } });
});
it("legacy web saves can toggle scout when they echo an unchanged preset", () => {
  const base = configSchema.parse({});
  const next = configSchema.parse(settingsPatch(base, { pairing: { ...base.pairing, scout: { ...base.pairing.scout, enabled: true } } }));
  expect(next.pairing).toMatchObject({ preset: "frugal", scout: { enabled: true }, check: { enabled: false } });
  expect(configSchema.parse(settingsPatch(next, { pairing: { preset: "off", scout: { enabled: true } } })).pairing.scout.enabled).toBe(false);
});
it.each([[false, false], [true, false], [true, true], [false, true]])(
  "keeps explicit custom on successive individual switch saves from %s/%s", (scout, check) => {
    let config = configSchema.parse({ pairing: { preset: "custom", scout: { enabled: scout }, check: { enabled: check } } });
    for (const part of ["scout", "check"] as const) {
      const enabled = !config.pairing[part].enabled;
      const other = part === "scout" ? "check" : "scout";
      const otherEnabled = config.pairing[other].enabled;
      config = configSchema.parse(settingsPatch(config, { pairing: { preset: "custom", [part]: { enabled } } }));
      expect(config.pairing).toMatchObject({ preset: "custom", [part]: { enabled }, [other]: { enabled: otherEnabled } });
    }
  });
it("check commands retain the prior delivery and presets affect both switches", async () => {
  const app = await testApp(); apps.push(app);
  const thread = await createThread(app, { userId: "owner", spaceId: "personal", channel: "web" });
  const command = async (text: string) => runCommand(app, await getThread(app, thread.id), text, { text, channel: "web", userId: "owner" });
  await command("/pair 检查 先拦");
  expect((await getThread(app, thread.id)).settings.pairing).toEqual({ check: { enabled: true, deliver: "hold" } });
  await command("/pair 检查");
  expect((await getThread(app, thread.id)).settings.pairing?.check?.deliver).toBe("hold");
  await command("/pair 稳");
  expect((await getThread(app, thread.id)).settings.pairing).toMatchObject({ scout: { enabled: true }, check: { enabled: true } });
  await command("/pair 省");
  expect((await getThread(app, thread.id)).settings.pairing).toMatchObject({ scout: { enabled: true }, check: { enabled: false } });
  await command("/pair 检查 先发后补");
  expect(await command("/pair")).toContain("检查 · 先发后补");
  await command("/pair 关");
  expect((await getThread(app, thread.id)).settings.pairing).toMatchObject({ scout: { enabled: false }, check: { enabled: false } });
});
