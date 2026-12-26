import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { one } from "../../../src/core/db.ts";
import { createUser, linkIdentity, OWNER, updateUser } from "../../../src/core/users.ts";
import { createSession, SESSION_COOKIE } from "../../../src/kernel/identity/login/sessions.ts";
import { boot } from "../../../src/main.ts";
import { memberMentions, mentionSettings, setMemberMentions } from "../../../src/kernel/runs/mention-settings.ts";
import { readyHome } from "../../helpers.ts";

const home = mkdtempSync(join(tmpdir(), "omem-member-mentions-"));
// 升级前的配置：本人自己调过几项，没有 members 这一块。
const old = { enabled: true, p2p: false, delayMinutes: 9, skipWhen: { read: false, reacted: true, replied: true }, guidance: "行政通知不用提醒", perDay: { triage: 40, handle: 7 }, to: "dm",
  reply: { lark: { group: "auto", p2p: "draft", p2pVia: "group", signedVia: "lark-cli" }, promoteAfter: 3 } };
writeFileSync(join(home, "config.json"), JSON.stringify({ mentions: old, lark: { appId: "cli_test", ownerOpenId: "ou_owner" } }));
const { app, server } = await boot(await readyHome(home), { port: 0, quiet: true, background: false });
afterAll(() => server.close());
await createUser(app, { id: "lin", name: "小林" });
await createUser(app, { id: "zhao", name: "小赵" });
const as = async (userId: string) => ({ cookie: `${SESSION_COOKIE}=${(await createSession(app, userId, { via: "link" })).token}` });
const call = async (method: "GET" | "PUT", userId: string, payload?: Record<string, unknown>) => {
  const r = await server.inject({ method, url: "/api/mentions/mine", headers: { ...await as(userId), "content-type": "application/json" }, ...(payload ? { payload } : {}) });
  return { status: r.statusCode, body: r.json() };
};

it("老配置升级后，本人每一项都和以前一样；成员默认是关的，回复只拟草稿", async () => {
  expect(await mentionSettings(app, OWNER)).toMatchObject(old);
  expect(app.config.mentions.members).toEqual({ allow: false, perDay: { triage: 30, handle: 10 } });
  expect(await mentionSettings(app, "lin")).toMatchObject({ enabled: false, delayMinutes: 9, guidance: "", to: "dm", skipWhen: { read: false }, perDay: { triage: 30, handle: 10 }, reply: { lark: { group: "draft", p2p: "off" } } });
});

it("没开放时成员打不开；开放以后各设各的，超过上限不收，收回后立刻不算数", async () => {
  expect(await call("PUT", "lin", { enabled: true })).toMatchObject({ status: 409 });
  app.config.mentions.members.allow = true;
  expect(await call("PUT", "lin", { enabled: true, delayMinutes: 0, guidance: "", "reply.group": "off" })).toMatchObject({ status: 200, body: { allow: true, values: { enabled: true, delayMinutes: 0 } } });
  expect((await call("PUT", "lin", { "perDay.handle": 11 })).status).toBe(400);
  expect((await call("PUT", "lin", { "reply.p2p": "auto" })).status).toBe(400);
  expect(await mentionSettings(app, "zhao")).toMatchObject({ enabled: false, delayMinutes: 9 });
  expect(await mentionSettings(app, OWNER)).toMatchObject(old);

  // false、0 和空都是他自己的选择，null 才是改回默认。
  expect((await memberMentions(app, "lin")).own).toEqual({ enabled: true, delayMinutes: 0, guidance: "", "reply.group": "off" });
  expect((await call("PUT", "lin", { delayMinutes: null })).body).toMatchObject({ values: { delayMinutes: 9 }, own: ["enabled", "guidance", "reply.group"] });

  // 他设得比上限少就按他的；上限后来调低了按上限。
  await setMemberMentions(app, "lin", { "perDay.handle": 8 });
  expect((await mentionSettings(app, "lin")).perDay.handle).toBe(8);
  app.config.mentions.members.perDay.handle = 5;
  expect((await mentionSettings(app, "lin")).perDay.handle).toBe(5);
  await updateUser(app, "lin", { disabled: true });
  expect((await mentionSettings(app, "lin")).enabled).toBe(false);
  await updateUser(app, "lin", { disabled: false });
  app.config.mentions.members.allow = false;
  expect((await mentionSettings(app, "lin")).enabled).toBe(false);
  app.config.mentions.members.allow = true;
});

it("做不到的几项写明原因；说明的内容不进审计；本人的不走这个接口", async () => {
  const before = (await call("GET", "lin")).body.unavailable;
  expect(before).toMatchObject({ lark: expect.stringContaining("飞书账号"), p2p: expect.stringContaining("私聊采集"), read: expect.any(String), replyP2p: expect.any(String) });
  await linkIdentity(app, "lin", "lark", "ou_lin", { kind: "alias", appId: "cli_test" });
  await updateUser(app, "lin", { settings: { larkCapture: { p2p: true } } });
  const after = (await call("GET", "lin")).body.unavailable;
  expect(after.lark).toBeUndefined();
  expect(after.p2p).toBeUndefined();

  await call("PUT", "lin", { guidance: "小王找我的都提醒" });
  const log = await one<{ detail: string }>(app.db, "select * from audit_events where action = 'mentions.self' order by rowid desc limit 1");
  expect(JSON.stringify(log)).toContain("guidance");
  expect(JSON.stringify(log)).not.toContain("小王");
  expect((await call("GET", OWNER)).status).toBe(400);
});
