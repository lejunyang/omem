import { afterEach, beforeEach, expect, it } from "vitest";
import type { App } from "../../../../../src/core/app.ts";
import { all, one, run } from "../../../../../src/core/db.ts";
import { createSpace } from "../../../../../src/core/spaces.ts";
import { callTool } from "../../../../../src/agents/tools.ts";
import { createRun } from "../../../../../src/kernel/agent/run/runs.ts";
import { sourceRoute } from "../../../../../src/context/sources/intake/archive.ts";
import { setLarkCliForTests } from "../../../../../src/adapters/channels/lark/lark-cli.ts";
import { backfillTick, pollLark, requestBackfill } from "../../../../../src/adapters/channels/lark/lark-personal.ts";
import { readChatHistory } from "../../../../../src/adapters/channels/lark/bot/lark-bot-history.ts";
import { testApp, testLarkConfig } from "../../../../helpers.ts";

let app: App;
let calls: string[];
const chat = (id: string, mode: string) => ({ chat_id: id, name: id, chat_mode: mode, ...(mode === "p2p" ? { p2p_target_type: "user", p2p_target_id: "ou_wang" } : {}) });
const old = Date.now() - 40 * 86400_000;
const message = (id: string, time: number) => ({ message_id: id, msg_type: "text", content: "退款流程周四上线", create_time: String(time), sender: { id: "ou_wang", name: "小王" } });
const sources = (chatId: string) => all<{ id: string; uri: string; hash: string; space_id: string; meta: string }>(app.db, "select id, uri, hash, space_id, meta from sources where uri = ? or uri like ? order by uri", `lark:${chatId}`, `lark:${chatId}@%`);
/** The archivist, told that this source waits for its judgement, tries to file it into the project's space. */
async function fileAway(id: string) {
  await run(app.db, "update source_routes set pending = 1, decision_hash = null where source_id = ?", id);
  const r = await createRun(app, { kind: "archive", userId: "owner", spaceId: "personal", title: "判断材料归属", input: { sourceIds: [id] } });
  const { hash } = (await one<{ hash: string }>(app.db, "select hash from sources where id = ?", id))!;
  return callTool({ app, runId: r.id, spaceId: "personal", spaces: null, tools: null, actor: "agent", userId: "owner", role: "archivist" }, "classify_source", { source_id: id, hash, space: "project-a", reason: "讲的是项目 A", verdict: "business" });
}

beforeEach(async () => {
  app = await testApp();
  await createSpace(app, { id: "project-a", name: "项目 A" });
  Object.assign(testLarkConfig(app), { appId: "cli_omem" });
  testLarkConfig(app).capture = { ...testLarkConfig(app).capture, mode: "all", attachments: false, docs: false, calendar: false, minutes: false, backfill: { days: 0, policies: [], pagesPerMinute: 60, concurrency: 4 } };
  calls = [];
  setLarkCliForTests(async (args) => {
    calls.push(args.slice(0, 3).join(" "));
    const id = args[args.indexOf("--chat-id") + 1];
    if (args[0] === "auth") return { data: { identities: { user: { openId: "ou_me" } } } };
    if (args.includes("+chat-list")) return { data: { chats: [chat("oc_dm", "p2p"), chat("oc_group", "group")] } };
    if (args[1] === "chats") return { data: { chat_mode: id === "oc_group2" ? "group" : "p2p", name: id } };
    if (args.includes("+chat-messages-list")) return { data: { has_more: false, messages: args.includes("desc") ? [message(`om_old_${id}`, old)] : [message(`om_new_${id}`, Date.now() - 60_000)] } };
    return { data: { messages: [], has_more: false } };
  });
});
afterEach(() => { setLarkCliForTests(null); app.db.close(); });

it("本人采的单聊和它的历史分页都写明是一对一，不等归属判断，归档角色也搬不走；群照常能归", async () => {
  await pollLark(app);
  await requestBackfill(app, "oc_dm", 0);
  await backfillTick(app);
  const mine = await sources("oc_dm");
  expect(mine).toHaveLength(2);
  for (const s of mine) {
    expect(JSON.parse(s.meta)).toMatchObject({ chatMode: "p2p", chatKind: "p2p" });
    expect(await sourceRoute(app, s.id)).toMatchObject({ mode: "fallback", pending: 0 });
    const tried = await fileAway(s.id);
    expect(tried.isError).toBe(true);
    expect(tried.text).toContain("一对一私聊");
  }
  expect(new Set((await sources("oc_dm")).map((s) => s.space_id))).toEqual(new Set(["personal"]));
  const [group] = await sources("oc_group");
  expect(await sourceRoute(app, group.id)).toMatchObject({ pending: 1 });
  expect((await fileAway(group.id)).isError).toBe(false);
  expect((await sources("oc_group"))[0].space_id).toBe("project-a");
});

it("以前存下、没写类型的单聊按采集记录认；下次写入时补上", async () => {
  await pollLark(app);
  const [s] = await sources("oc_dm");
  await run(app.db, "update sources set meta = '{\"chatId\":\"oc_dm\"}' where id = ?", s.id);
  expect((await fileAway(s.id)).text).toContain("一对一私聊");
  setLarkCliForTests(async (args) => (args[0] === "auth" ? { data: { identities: { user: { openId: "ou_me" } } } }
    : args.includes("+chat-list") ? { data: { chats: [chat("oc_dm", "p2p")] } }
      : { data: { messages: args.includes("+chat-messages-list") ? [message("om_later", Date.now())] : [], has_more: false } }));
  await pollLark(app);
  expect(JSON.parse((await sources("oc_dm"))[0].meta)).toMatchObject({ chatMode: "p2p", chatKind: "p2p" });
});

it("没采过的会话直接回溯历史，先问清是不是一对一，只问一次", async () => {
  for (const id of ["oc_never", "oc_group2"]) await requestBackfill(app, id, 0);
  await backfillTick(app);
  await backfillTick(app);
  const [dm] = await sources("oc_never"), [group] = await sources("oc_group2");
  expect(JSON.parse(dm.meta)).toMatchObject({ month: expect.any(String), chatMode: "p2p" });
  expect(await sourceRoute(app, dm.id)).toMatchObject({ pending: 0 });
  expect(JSON.parse(group.meta)).toMatchObject({ chatMode: "group" });
  expect(await sourceRoute(app, group.id)).toMatchObject({ pending: 1 });
  expect(calls.filter((c) => c === "im chats get")).toHaveLength(2);
});

it("机器人读回来的私聊历史也写明是一对一", async () => {
  await run(app.db, "insert into kv(key, value) values('lark_owner_chat', 'oc_bot')");
  const client = { im: { message: { list: async () => ({ code: 0, data: { items: [{ message_id: "om_b", msg_type: "text", create_time: String(old), sender: { id: "ou_owner", id_type: "open_id" }, body: { content: "{\"text\":\"查一下\"}" } }] } }) } } };
  await readChatHistory(app, client, { chatId: "oc_bot" });
  await readChatHistory(app, client, { chatId: "oc_g" });
  expect(JSON.parse((await sources("oc_bot"))[0].meta)).toMatchObject({ chatMode: "p2p", chatKind: "bot" });
  expect(JSON.parse((await sources("oc_g"))[0]?.meta ?? "{}")).toMatchObject({ chatMode: "group" });
});
