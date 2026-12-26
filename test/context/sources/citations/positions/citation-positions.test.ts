import { execFileSync } from "node:child_process";
import { setImmediate } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { App } from "../../../../../src/core/app.ts";
import { one, run } from "../../../../../src/core/db.ts";
import { createUser } from "../../../../../src/core/users.ts";
import { resolveCitations } from "../../../../../src/kernel/channels/citations.ts";
import { storeConnection } from "../../../../../src/kernel/identity/vault.ts";
import { registeredExtensions } from "../../../../../src/kernel/modules/extension-points.ts";
import { syncModules } from "../../../../../src/kernel/modules/host.ts";
import { asLarkUser } from "../../../../../src/adapters/channels/lark/auth/lark-user.ts";
import * as cli from "../../../../../src/adapters/channels/lark/lark-cli.ts";
import { upsertSource } from "../../../../../src/context/sources/store.ts";
import { testApp, testHome, testLarkConfig } from "../../../../helpers.ts";

// Missing chat positions of cited Feishu messages (kernel/channels/citations.ts prefetchLarkPositions),
// read through the Feishu module's `citationReaders`. The expected arguments, identities and writes are
// the ones the direct lark-cli call produced before the move.

const CHAT = "oc_demo1";
const MGET = (ids: string) => ["im", "+messages-mget", "--message-ids", ids, "--no-reactions", "--as", "user", "--format", "json"];
const apps: App[] = [];
type Call = { args: string[]; as: string | undefined; store: cli.LarkActor | undefined };

afterEach(async () => {
  cli.setLarkCliForTests(null);
  vi.restoreAllMocks();
  syncModules({ modules: { disabled: [] } });
  for (const app of apps.splice(0)) app.db.close();
  await setImmediate();
});

async function fixture(appGiven?: Awaited<ReturnType<typeof testApp>>) {
  const app = appGiven === undefined ? await testApp() : appGiven;
  apps.push(app);
  // A member's lark-cli call needs the app id with their token (auth/lark-user.ts).
  testLarkConfig(app).appId = "cli_test";
  const chat = await upsertSource(app, { spaceId: "personal", kind: "chat", uri: `lark:${CHAT}`, title: "退款改造群", text: "[2026-10-29 09:00] 小王: 退款失败了 (om_a1)\n[2026-10-29 09:01] 小李: 我看看 (om_a2)" });
  await run(app.db, "insert into lark_messages(message_id, chat_id, content, create_ms, source_id, line) values('om_a2', ?, '我看看', 2, ?, 2)", CHAT, chat.id);
  // A message the bot's own chat holds: no lark_messages row, the position goes on the omem message.
  await run(app.db, "insert into conversations(id, space_id, channel, title, external_id, created_at, updated_at) values('c_bot', 'personal', 'lark', '机器人私聊', ?, 'x', 'x')", CHAT);
  await run(app.db, "insert into messages(id, conversation_id, role, text, meta, created_at) values('msg0abcdefgh', 'c_bot', 'user', '帮我查一下', ?, 'x')", JSON.stringify({ externalId: "om_b1" }));
  const calls: Call[] = [];
  const answer = (fail?: (as: string | undefined) => boolean) => cli.setLarkCliForTests(async (args, _cwd, as) => {
    calls.push({ args, as, store: cli.larkActor.getStore() });
    if (fail?.(as)) throw new Error("飞书 CLI：示例失败");
    return { ok: true, data: { messages: [{ message_id: "om_a2", message_position: "42" }, { message_id: "om_b1", message_position: 43 }] } };
  });
  answer();
  const md = `他回了。[回复](src:${chat.id}#L2) 你问的。[原话](msg:msg0abcdefgh)`;
  const linked = `他回了。[(1)](https://applink.feishu.cn/client/chat/open?openChatId=${CHAT}&position=42) 你问的。[(2)](https://applink.feishu.cn/client/chat/open?openChatId=${CHAT}&position=43)`;
  const unknown = `他回了。[(1)](https://applink.feishu.cn/client/chat/open?openChatId=${CHAT}) 你问的。[(2)](https://applink.feishu.cn/client/chat/open?openChatId=${CHAT})`;
  const written = async () => ({
    line: (await one<{ position: number | null }>(app.db, "select position from lark_messages where message_id = 'om_a2'"))?.position ?? null,
    message: (await one<{ p: number | null }>(app.db, "select json_extract(meta, '$.larkPosition') p from messages where id = 'msg0abcdefgh'"))?.p ?? null,
  });
  const member = async (id: string) => {
    await createUser(app, { id, name: id === "reader-a" ? "小林" : "小王" });
    await storeConnection(app, { userId: id, provider: "lark", accountId: `on_${id}`, accountName: id, scopes: [], accessToken: `at_${id}`, expiresIn: 7200 });
    return id;
  };
  return { app, calls, answer, md, linked, unknown, written, member };
}

const states = [["飞书开着", false], ["飞书关着", true]] as const;

describe("引用位置经 citationReaders 补读", () => {
  it.each(states)("%s：本人（没有飞书上下文）", async (_label, off) => {
    const { app, calls, md, linked, unknown, written } = await fixture();
    const spy = vi.spyOn(cli, "larkCli");
    if (off) syncModules({ modules: { disabled: ["lark"] } });
    const out = await resolveCitations(app, md, {});
    if (off) {
      // Not read: the citations open the chat, as when the position is unknown; nothing is written.
      expect(calls).toEqual([]);
      expect(spy).not.toHaveBeenCalled();
      expect(out).toBe(unknown);
      expect(await written()).toEqual({ line: null, message: null });
      return;
    }
    expect(spy).toHaveBeenCalledExactlyOnceWith(MGET("om_a2,om_b1"), 15_000);
    // lark-cli's own login: no person's token, no context around the call.
    expect(calls).toEqual([{ args: MGET("om_a2,om_b1"), as: undefined, store: undefined }]);
    expect(out).toBe(linked);
    expect(await written()).toEqual({ line: 42, message: 43 });
    await resolveCitations(app, md, {});
    expect(calls).toHaveLength(1);
  });

  it.each(states)("%s：为成员做时用成员自己的登录，不换掉他所在的上下文", async (_label, off) => {
    const { app, calls, md, linked, unknown, written, member } = await fixture();
    const reader = await member("reader-a");
    if (off) syncModules({ modules: { disabled: ["lark"] } });
    let outer: cli.LarkActor | undefined;
    const out = await asLarkUser(app, reader, async () => {
      outer = cli.larkActor.getStore();
      return resolveCitations(app, md, {});
    }, "run-a");
    if (off) {
      expect(calls).toEqual([]);
      expect(out).toBe(unknown);
      expect(await written()).toEqual({ line: null, message: null });
      return;
    }
    expect(calls).toHaveLength(1);
    expect(calls[0].args).toEqual(MGET("om_a2,om_b1"));
    expect(calls[0].as).toBe(reader);
    // The very context the caller was in (its run included), not a new one for the same person.
    expect(calls[0].store).toBe(outer);
    expect(calls[0].store).toMatchObject({ userId: reader, runId: "run-a" });
    expect(out).toBe(linked);
    expect(await written()).toEqual({ line: 42, message: 43 });
  });

  it.each(states)("%s：上下文的调用检查照旧生效（撤回同意的成员、换身份后没声明的本人登录）", async (_label, off) => {
    const { app, calls, md, unknown, written, member } = await fixture();
    const reader = await member("reader-a");
    if (off) syncModules({ modules: { disabled: ["lark"] } });
    const refused: string[] = [];
    // A rule's member who withdrew consent (lark-user.ts asRuleLarkUser), and the owner's login in a run
    // switched to a member (tools/identity.ts runWithLarkIdentity): both refuse before lark-cli runs.
    const guards = [
      { app, userId: reader, ruleId: "rule-a", runId: "run-a", beforeCall: () => { refused.push(reader); throw new Error("已撤回同意"); } },
      { app, userId: "owner", runId: "run-b", beforeCall: () => { refused.push("owner"); throw new Error("本次调用没有声明飞书个人身份"); } },
    ];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    for (const guard of guards) {
      expect(await cli.larkActor.run(guard, () => resolveCitations(app, md, {}))).toBe(unknown);
      // Recorded as a failure for that reader: not tried again within ten minutes.
      expect(await cli.larkActor.run(guard, () => resolveCitations(app, md, {}))).toBe(unknown);
    }
    expect(calls).toEqual([]);
    expect(await written()).toEqual({ line: null, message: null });
    expect(refused).toEqual(off ? [] : [reader, "owner"]);
    expect(warn).toHaveBeenCalledTimes(off ? 0 : 2);
  });

  it.each(states)("%s：失败按人记，十分钟后再试", async (_label, off) => {
    const { app, calls, answer, md, linked, unknown, member } = await fixture();
    const a = await member("reader-a"), b = await member("reader-b");
    answer((as) => as === a);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    if (off) syncModules({ modules: { disabled: ["lark"] } });
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const as = (userId: string) => asLarkUser(app, userId, () => resolveCitations(app, md, {}));
    expect(await as(a)).toBe(unknown);
    expect(await as(a)).toBe(unknown);
    expect(calls.map((c) => c.as)).toEqual(off ? [] : [a]);
    expect(await as(b)).toBe(off ? unknown : linked);
    expect(calls.map((c) => c.as)).toEqual(off ? [] : [a, b]);
    await run(app.db, "update lark_messages set position = null");
    await run(app.db, "update messages set meta = json_remove(meta, '$.larkPosition')");
    clock.mockReturnValue(start + 10 * 60_000 + 1);
    answer();
    expect(await as(a)).toBe(off ? unknown : linked);
    expect(calls.map((c) => c.as)).toEqual(off ? [] : [a, b, a]);
  });

  it("关着时不记失败：开回来立刻补读", async () => {
    const { app, calls, md, linked, unknown } = await fixture();
    syncModules({ modules: { disabled: ["lark"] } });
    expect(await resolveCitations(app, md, {})).toBe(unknown);
    syncModules({ modules: { disabled: [] } });
    expect(await resolveCitations(app, md, {})).toBe(linked);
    expect(calls).toHaveLength(1);
  });

  it.each([
    ["采集模式为 off", "off", []],
    ["飞书模块关闭且采集模式为 all", "all", ["lark"]],
  ] as const)("%s 时不向飞书补读引用位置", async (_label, mode, disabled) => {
    const { app, calls, md, unknown, written } = await fixture(await testApp(await testHome({
      modules: { disabled },
      lark: { capture: { mode } },
    })));
    const request = vi.spyOn(cli, "larkCli");
    expect(await resolveCitations(app, md)).toBe(unknown);
    expect(request).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
    expect(await written()).toEqual({ line: null, message: null });
  });

  it("citationReaders 只由飞书登记，关掉后为空，开回来是同一个处理者", async () => {
    const { citationReaderOf } = await import("../../../../../src/kernel/channels/citation-readers.ts");
    const { app } = await fixture();
    expect(registeredExtensions("citationReaders").map((entry) => entry.module)).toEqual(["lark"]);
    const opened = citationReaderOf("lark");
    expect(opened?.channel).toBe("lark");
    expect(citationReaderOf("telegram")).toBeNull();
    // The reader is whoever the current work is for; outside any Feishu context, nobody (the owner's own login).
    expect(opened!.reader()).toBeNull();
    expect(asLarkUser(app, "owner", () => opened!.reader())).toBeNull();
    expect(asLarkUser(app, "reader-a", () => opened!.reader())).toBe("reader-a");
    syncModules({ modules: { disabled: ["lark"] } });
    expect(citationReaderOf("lark")).toBeNull();
    syncModules({ modules: { disabled: [] } });
    expect(citationReaderOf("lark")).toBe(opened);
  });

  it.each(["src/kernel/channels/citation-readers.ts", "src/kernel/channels/citations.ts"])("%s 能单独作为原生 ESM 入口加载", (entry) => {
    expect(execFileSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify("./" + entry)}); console.log('loaded')`],
      { encoding: "utf8", windowsHide: true }).trim()).toBe("loaded");
  });
});
