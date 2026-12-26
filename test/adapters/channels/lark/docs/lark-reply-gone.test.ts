import { afterEach, describe, expect, it } from "vitest";
import { run, one } from "../../../../../src/core/db.ts";
import { setupLarkBot } from "../../../../../src/adapters/channels/lark/bot/lark-bot.ts";
import { buildCard, onLarkSent, sendLark, setLarkBotClient, setReplyFallback } from "../../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { testApp, testLarkConfig } from "../../../../helpers.ts";

type Post = { to: string; inThread: boolean; text: string; id: string };

/** Replies under a message in `gone` fail as Feishu does for a recalled one. */
function fakeClient(posts: Post[], gone: Set<string>) {
  const overrides: Record<string, (...a: any[]) => Promise<unknown>> = {
    request: async (o: { url: string }) => (o.url.includes("/bot/v3/info") ? { bot: { open_id: "ou_bot", app_name: "小助手" } } : { code: 0, data: {} }),
    "im.message.reply": async ({ path, data }: any) => {
      if (gone.has(path.message_id)) return { code: 230011, msg: "The message was withdrawn." };
      const id = `om_bot_${posts.length + 1}`;
      posts.push({ to: path.message_id, inThread: !!data.reply_in_thread, text: String(data.content ?? ""), id });
      return { code: 0, data: { message_id: id } };
    },
    "im.message.create": async ({ data }: any) => {
      const id = `om_bot_${posts.length + 1}`;
      posts.push({ to: data.receive_id, inThread: false, text: String(data.content ?? ""), id });
      return { code: 0, data: { message_id: id, chat_id: data.receive_id } };
    },
  };
  const make = (path: string): any =>
    new Proxy(function () {}, {
      get: (_t, k) => (typeof k !== "string" || k === "then" ? undefined : make(path ? `${path}.${k}` : k)),
      apply: (_t, _this, args) => (overrides[path] ?? (async () => ({ code: 0, data: {} })))(...args),
    });
  return make("");
}

afterEach(() => {
  onLarkSent(null);
  setReplyFallback(null);
  setLarkBotClient("main", null);
});

async function setup(gone: string[]) {
  const app = await testApp();
  testLarkConfig(app).ownerOpenId = "ou_owner";
  await run(app.db, "insert into kv(key,value) values('lark_owner_chat','oc_dm')");
  const posts: Post[] = [];
  await setupLarkBot(app, "main", fakeClient(posts, new Set(gone)));
  // 小王 asked in a topic of the team chat; the topic's root is someone else's message.
  await run(app.db, "insert into lark_people(email,name,cli_open_id,bot_open_id,user_id,updated_at) values(null,'小王','ou_cli_wang','ou_wang','u_wang',?)", new Date().toISOString());
  const msg = (id: string, parent: string | null, sender: string, ms: number) =>
    run(app.db, "insert into lark_messages(message_id,chat_id,thread_id,parent_id,sender_id,sender_name,sender_kind,msg_type,content,create_ms) values(?,?,?,?,?,?,?,?,?,?)",
      id, "oc_team", "omt_1", parent, sender, "", "user", "text", "", ms);
  await msg("om_root", null, "ou_lin", 1000);
  await msg("om_q", "om_root", "ou_wang", 2000);
  await run(app.db, "insert into runs(id,kind,space_id,status,title,input,created_at) values('r_ans','ask','personal','done','问','{}',?)", new Date().toISOString());
  return { app, posts };
}

describe("the message a reply quotes was recalled", () => {
  it("in a topic: replies under the topic's root instead, @-ing the asker, and notes it on the run", async () => {
    const { app, posts } = await setup(["om_q"]);
    await sendLark({ replyTo: "om_q", inThread: true, runId: "r_ans" }, { markdown: "查到了：配置写错了" });
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ to: "om_root", inThread: true });
    expect(posts[0].text).toContain("<at id=ou_wang></at>");
    expect(posts[0].text).toContain("配置写错了");
    const ev = await one<{ data: string }>(app.db, "select data from run_events where run_id = 'r_ans' and type = 'status'");
    expect(JSON.parse(ev!.data).text).toBe("原消息已撤回，改为回复在话题里另一条消息下");
  });

  it("the whole topic is gone as well: posts in the chat itself", async () => {
    const { posts } = await setup(["om_q", "om_root"]);
    const card = buildCard({ title: "退款对比", blocks: [{ markdown: "两种做法" }] });
    await sendLark({ replyTo: "om_q", inThread: true }, { card });
    expect(posts).toEqual([expect.objectContaining({ to: "oc_team", inThread: false })]);
    expect(posts[0].text).toContain("<at id=ou_wang></at>");
  });

  it("not in a topic: straight into the chat it was asked in", async () => {
    const { app, posts } = await setup(["om_plain"]);
    await run(app.db, "insert into lark_messages(message_id,chat_id,sender_id,sender_kind,create_ms) values('om_plain','oc_other','ou_wang','user',3000)");
    await sendLark({ replyTo: "om_plain", inThread: false }, { text: "好的" });
    expect(posts).toEqual([expect.objectContaining({ to: "oc_other" })]);
    expect(posts[0].text).toContain('<at user_id=\\"ou_wang\\"></at> 好的');
  });

  it("callers that need the reply itself (opening a topic under it) still fail", async () => {
    const { posts } = await setup(["om_q"]);
    await expect(sendLark({ replyTo: "om_q", inThread: true, onReplyGone: "fail" }, { text: "开个话题" })).rejects.toThrow(/230011/);
    expect(posts).toEqual([]);
  });

  it("a recalled message nobody recorded, with no chat given: the error stands for the caller's own fallback", async () => {
    const { posts } = await setup(["om_unknown"]);
    await expect(sendLark({ replyTo: "om_unknown", inThread: false }, { text: "x" })).rejects.toThrow(/230011/);
    expect(posts).toEqual([]);
  });
});
