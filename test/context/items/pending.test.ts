import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { saveSkill } from "../../../src/kernel/agent/prompt/specs.ts";
import { run } from "../../../src/core/db.ts";
import { createUser } from "../../../src/core/users.ts";
import { pendingActions, type PendingAction } from "../../../src/context/items/pending.ts";
import { workOverview } from "../../../src/context/items/work/work-http.ts";
import { testApp, testHome } from "../../helpers.ts";
import { registerChannel } from "../../../src/kernel/channels/registry.ts";
import { syncModules } from "../../../src/kernel/modules/host.ts";

describe("pending actions", async () => {
  const app = await testApp();
  const at = "2026-05-03T01:00:00.000Z";
  let actions: PendingAction[];
  const via = (kind: PendingAction["via"]) => actions.filter(a => a.via === kind);
  beforeAll(async () => {
    await createUser(app, { id: "member", name: "成员" });
    for (const [id, space, user, status, parent] of [
      ["line", "personal", "owner", "open", null], ["leaf", "personal", "owner", "candidate", "line"],
      ["theirs", "personal-member", "member", "candidate", null], ["revoked", "personal", "member", "candidate", null],
    ]) await run(app.db, "insert into items(id,space_id,user_id,title,status,parent_id,kind,created_at,updated_at) values(?,?,?,?,?,?,'todo',?,?)", id, space, user, id, status, parent, at, at);
    for (const [id, user, item] of [["q", "owner", "leaf"], ["mine", "member", "theirs"], ["hidden", "member", "revoked"]])
      await run(app.db, `insert into asks(id,user_id,kind,question,options,status,created_at,context) values(?,?,'question',?,'[]','pending',?,?)`, id, user, "**要确认**<b>吗</b>？ 下一句。\n\n理由", at, JSON.stringify({ handler: "item-follow", itemId: item }));
    await run(app.db, "insert into asks(id,user_id,kind,question,options,status,created_at,context) values('chip','owner','suggestion','接着查上周的？','[]','pending',?,'{}')", at);
    await run(app.db, `insert into asks(id,user_id,kind,question,options,status,created_at,context)
      values('hidden-line','member','question','建成工作线？','[]','pending',?,?)`, at,
      JSON.stringify({ handler: "line-propose", proposals: [{ items: ["revoked"] }] }));
    await run(app.db, "insert into item_flows(item_id,flow_id,definition,started_at,started_by,updated_at) values('leaf','flow',?,?, 'owner',?)",
      JSON.stringify({ name: "验收", stages: [{ id: "a", name: "复核" }, { id: "b", name: "交付" }] }), at, at);
    for (const [id, ask] of [["a", "q"], ["b", null]]) {
      await run(app.db, "insert into item_stages(item_id,stage_id,state,ask_id,since,updated_at) values('leaf',?,'gated',?,?,?)", id, ask, at, at);
      await run(app.db, "insert into item_changes(id,item_id,at,type,summary,refs,run_id,status,ask_id,updated_at) values(?,'leaf',?,'note','有变化','[]','','asked',?,?)", id, at, ask, at);
    }
    for (const [id, item] of [["m1", "line"], ["m2", "leaf"]])
      await run(app.db, "insert into metrics(id,name,item_id,status,created_at,updated_at) values(?,?,?,'proposed',?,?)", id, id, item, at, at);
    await run(app.db, "insert into metrics(id,name,space_id,status,created_at,updated_at) values('private','自己的指标','personal-member','proposed',?,?)", at, at);
    const recentDraft = new Date(Date.now() - 86_400_000).toISOString();
    const oldDraft = new Date(Date.now() - 3 * 86_400_000).toISOString();
    await run(app.db, "insert into card_interactions(id,purpose,created_at) values('old-draft','draft',?)", oldDraft);
    for (const [n, purpose] of ["draft", "watch-draft", "meeting-answer", "draft"].entries()) {
      await run(app.db, "insert into card_interactions(id,purpose,created_at) values(?,?,?)", `recent-${n}`, purpose, recentDraft);
    }
    for (const id of ["a", "b"])
      await run(app.db, "insert into profile_proposals(id,target,kind,title,body,created_at) values(?,'assistant','prompt','调整','{}',?)", id, at);
    await saveSkill(app, { name: "example", description: "示例", body: "读材料", status: "draft" });
    for (const [id, user, item, space] of [["u", "owner", "leaf", "personal"], ["secret", "member", "theirs", "personal"]])
      await run(app.db, "insert into item_update_proposals(id,item_id,user_id,from_space,note,source_refs,created_at) values(?,?,?,?,'有进展','[]',?)", id, item, user, space, at);
    actions = await pendingActions(app, "owner");
  });
  afterAll(() => app.db.close());
  it("asks carry an answer link and first sentence", () => {
    expect(via("ask")).toMatchObject([{ id: "ask:q", title: "要确认吗？", askId: "q", href: "#/ui/q", lineTitle: "line" }]);
  });
  it("only stages without a listed ask need their own entry", () => {
    expect(via("stage")).toMatchObject([{ id: "stage:leaf:b", group: "work", lineId: "line" }]);
  });
  it("only the change named by the card is suppressed", () => {
    expect(via("change")).toMatchObject([{ id: "change:b", itemId: "leaf" }]);
  });
  it("keeps the unlinked change in the legacy work list alongside its sibling’s card", async () => {
    const { waiting, pending } = await workOverview(app, "owner");
    expect(waiting.changes.map(c => c.id)).toEqual(["b"]);
    expect(waiting.asks.map(a => a.id)).toEqual(["q"]);
    expect(waiting.total).toBe(pending.length);
  });
  // What the assistant handles by default waits for nobody: items it follows by itself, proposed metrics,
  // progress another space found for an item, and the reply chips under an answer.
  it("leaves out what the assistant handles by default", async () => {
    expect(actions.filter(a => /^(candidate|metric):/.test(a.id))).toEqual([]);
    expect(actions.some(a => a.id === "ask:chip")).toBe(false);
    expect((await workOverview(app, "owner")).waiting.candidates).toEqual([]);
  });
  it("groups only the last two days of drafts by purpose", async () => {
    const recent = new Date(Date.now() - 86_400_000).toISOString();
    await run(app.db, `insert into asks(id,kind,status,created_at,context) values('reply','question','pending',?,'{"handler":"mention-reply","notificationOnly":true}')`, recent);
    await run(app.db, `insert into card_interactions(id,purpose,payload,created_at) values('reply-card','ask','{"askId":"reply"}',?)`, recent);
    const drafts = (await pendingActions(app, "owner")).filter(a => a.via === "draft");
    expect(drafts).toHaveLength(4);
    expect(drafts).toContainEqual(expect.objectContaining({ id: "draft:draft", count: 2 }));
    expect((await workOverview(app, "owner")).waiting.drafts).toBe(5);
  });
  it("includes cross-space update proposals still waiting for a look", () => expect(via("item-update")).toMatchObject([{ id: "item-update:u", lineId: "line" }]));
  it("groups profile proposals", () => expect(via("profile")).toMatchObject([{ count: 2 }]));
  // A draft skill is one somebody switched off (what an agent saves is in use at once): nothing waits on the owner for it.
  it("does not list a switched-off skill as waiting", () => expect(actions.filter((a) => a.id.startsWith("skill:"))).toEqual([]));
  it("restricts ownership, item and originating space before projecting", async () => {
    expect((await pendingActions(app, "member")).map(a => a.id).sort()).toEqual(["ask:mine"]);
  });
});

it.each(["没有主实例", "只有额外实例", "缺少深链能力", "深链不可用", "模块关闭"])("草稿入口在%s时回到工作页", async (state) => {
  const app = await testApp(await testHome({
    lark: { enabled: true, appId: "cli_demo" },
    modules: { disabled: state === "模块关闭" ? ["lark"] : [] },
  }));
  let remove: (() => void) | undefined;
  try {
    if (["只有额外实例", "缺少深链能力", "深链不可用"].includes(state)) {
      remove = registerChannel(app, {
        id: state === "只有额外实例" ? "lark:extra" : "lark", provider: "lark", label: "演示机器人", maxLength: 18000, caps: {},
        direct: () => null, send: async () => null, notice: false,
        ...(state === "缺少深链能力" ? {} : { botLink: () => state === "深链不可用" ? null : "https://applink.feishu.cn/client/bot/open?appId=cli_extra" }),
      });
    }
    await run(app.db, "insert into card_interactions(id,purpose,created_at) values('pending-draft','draft',?)", new Date().toISOString());
    expect((await pendingActions(app, "owner")).find(a => a.via === "draft")).toMatchObject({ href: "#/work", count: 1 });
  } finally {
    remove?.();
    app.db.close();
    syncModules({});
  }
});
