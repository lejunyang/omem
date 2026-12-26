import { afterEach, expect, it } from "vitest";
import { configSchema, pairRewriteSchema } from "../../../../src/core/config.ts";
import { createThread, getThread } from "../../../../src/kernel/agent/session/threads.ts";
import { settingsPatch } from "../../../../src/kernel/identity/settings-sections.ts";
import { runCommand } from "../../../../src/loops/chat/commands.ts";
import { testApp } from "../../../helpers.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => { for (const app of apps.splice(0)) app.db.close(); });

it("默认关，只有主人能用；等多久和渠道有范围", () => {
  expect(configSchema.parse({}).pairing).toMatchObject({ preset: "off",
    rewrite: { enabled: false, show: "both", waitSeconds: 45, channels: ["web", "lark-p2p"], members: false } });
  for (const bad of [{ waitSeconds: 9 }, { waitSeconds: 601 }, { show: "original" }, { channels: ["cli"] }])
    expect(pairRewriteSchema.safeParse(bad).success).toBe(false);
});

it("不进“省”“稳”：只在自定义里开，换到别的档就关上，细项留着", () => {
  expect(configSchema.parse({ pairing: { rewrite: { enabled: true } } }).pairing).toMatchObject({ preset: "custom", rewrite: { enabled: true } });
  expect(configSchema.parse({ pairing: { preset: "steady", rewrite: { enabled: true } } }).pairing.rewrite.enabled).toBe(false);
  const base = configSchema.parse({ pairing: { preset: "custom", scout: { enabled: true }, rewrite: { enabled: true, waitSeconds: 60 } } });
  const save = (pairing: object) => configSchema.parse(settingsPatch(base, { pairing })).pairing;
  expect(save({ preset: "frugal" })).toMatchObject({ preset: "frugal", scout: { enabled: true }, rewrite: { enabled: false, waitSeconds: 60 } });
  expect(save({ rewrite: { show: "final" } })).toMatchObject({ preset: "custom", rewrite: { enabled: true, show: "final", waitSeconds: 60 } });
  expect(save({ rewrite: { enabled: false } })).toMatchObject({ preset: "frugal", rewrite: { enabled: false } });
});

it("/pair 改稿 只动这一个会话；换档时一起关上", async () => {
  const app = await testApp(); apps.push(app);
  const thread = await createThread(app, { userId: "owner", spaceId: "personal", channel: "web" });
  const command = async (text: string) => runCommand(app, await getThread(app, thread.id), text, { text, channel: "web", userId: "owner" });
  const saved = async () => (await getThread(app, thread.id)).settings.pairing;
  expect(await command("/pair 改稿")).toContain("改稿：开（会话设置）");
  expect(await saved()).toEqual({ rewrite: { enabled: true } });
  await command("/pair 改稿 关");
  expect(await saved()).toEqual({ rewrite: { enabled: false } });
  await command("/pair 改稿");
  await command("/pair 稳");
  expect(await saved()).toMatchObject({ check: { enabled: true }, rewrite: { enabled: false } });
  expect(app.config.pairing.rewrite.enabled).toBe(false);
  expect(await command("/pair 不认识的")).toContain("改稿|改稿 关");
});
