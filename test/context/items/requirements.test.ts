import { describe, expect, it } from "vitest";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { addMember, createUser } from "../../../src/core/users.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addLocalMaterials, materialsBrief } from "../../../src/context/items/work/materials.ts";
import { findReq, ownerCorrections, recordReqStatus, reqDetail, reqTree, reqVersions, saveReqs, type ReqOp, type ReqWriter } from "../../../src/context/items/work/requirements.ts";
import { upsertItem } from "../../../src/context/items/store.ts";
import { search } from "../../../src/context/search/search.ts";
import { testApp } from "../../helpers.ts";

const app = await testApp();
await createSpace(app, { id: "shop", name: "示例商城", kind: "project" });
await createSpace(app, { id: "pay", name: "支付", kind: "project" });
const owner: ReqWriter = { by: "user", label: "本人" };
const open: Parameters<typeof saveReqs>[3] = { canWrite: () => {}, canRead: () => {}, defaultSpace: "shop" };
const save = (ops: ReqOp[], w: ReqWriter = owner, check = open) => saveReqs(app, ops, w, check);

describe("requirement trees", () => {
  it("builds a tree in one batch, keeps kinds in their places, and indexes features but not test points", async () => {
    const r = await save([
      { op: "add", key: "sys", kind: "system", title: "示例商城后台" },
      { op: "add", key: "refund", parent: "$sys", kind: "page", title: "退款申请页" },
      { op: "add", key: "amount", parent: "$refund", kind: "feature", title: "退款金额只算未发货的行", body: "已发货的行不退款，运费按比例。", acceptance: "部分发货的订单只退未发货部分" },
      { op: "add", parent: "$amount", kind: "test", title: "部分发货：只退未发货的两行", tests: [{ file: "refund.test.ts", name: "partial shipment" }] },
    ]);
    expect(r.done).toHaveLength(4);
    const tree = await reqTree(app, "shop");
    expect(tree.map((n) => [n.depth, n.kind, n.title])).toEqual([
      [0, "system", "示例商城后台"],
      [1, "page", "退款申请页"],
      [2, "feature", "退款金额只算未发货的行"],
      [3, "test", "部分发货：只退未发货的两行"],
    ]);
    expect(tree.every((n) => n.confirmed)).toBe(true);
    await expect(() => save([{ op: "add", kind: "test", title: "没有上级的测试点" }])).rejects.toThrow(/测试点不能放在最上层/);
    await expect(() => save([{ op: "add", parent: r.keys.sys, kind: "system", title: "系统套系统" }])).rejects.toThrow(/不能放在/);

    const hits = await search(app, "未发货 退款金额", { userId: "owner", spaces: ["shop"], only: ["requirements"] });
    expect(hits[0].id).toBe(r.keys.amount);
    expect(await search(app, "partial shipment 两行", { userId: "owner", spaces: ["shop"], only: ["requirements"] })).toEqual([]);
  });

  it("tells a correction from a business change, keeps every version, and removes subtrees", async () => {
    const amount = (await reqTree(app, "shop")).find((n) => n.kind === "feature")!;
    await expect(() => save([{ op: "edit", id: amount.id, change: "change", body: "运费不退。" }])).rejects.toThrow(/写清为什么变/);
    await save([{ op: "edit", id: amount.id, change: "correct", title: "退款金额只算未发货的商品行" }]);
    await save([{ op: "edit", id: amount.id, change: "change", body: "已发货的行不退款，运费不退。", reason: "运营决定运费一律不退", source_refs: ["src:s-demo#L3"] }]);
    const versions = await reqVersions(app, amount.id);
    expect(versions.map((v) => [v.version, v.change])).toEqual([[1, "create"], [2, "correct"], [3, "change"]]);
    expect(versions[2]).toMatchObject({ reason: "运营决定运费一律不退", sourceRefs: ["src:s-demo#L3"], body: "已发货的行不退款，运费不退。" });

    // An Agent's write waits for the owner; the owner's confirmation is recorded too.
    await save([{ op: "edit", id: amount.id, change: "correct", acceptance: "部分发货只退未发货部分，运费不退" }], { by: "agent", label: "req-splitter" });
    expect((await findReq(app, amount.id))!.confirmed).toBe(false);
    await expect(() => save([{ op: "confirm", id: amount.id }], { by: "agent", label: "x" })).rejects.toThrow(/本人确认/);
    await save([{ op: "confirm", id: amount.id }]);
    expect((await findReq(app, amount.id))!.confirmed).toBe(true);

    const page = (await reqTree(app, "shop")).find((n) => n.kind === "page")!;
    await expect(() => save([{ op: "delete", id: page.id, change: "change" }])).rejects.toThrow(/为什么不要了/);
    await save([{ op: "delete", id: page.id, change: "change", reason: "退款改走客服工单" }]);
    expect((await reqTree(app, "shop")).map((n) => n.kind)).toEqual(["system"]);
    expect((await reqTree(app, "shop", { removed: true })).filter((n) => n.status === "removed")).toHaveLength(3);
    expect((await reqVersions(app, amount.id)).at(-1)).toMatchObject({ change: "remove", reason: "随上级「退款申请页」一起" });
    await save([{ op: "restore", id: page.id }, { op: "restore", id: amount.id }]);
    expect((await reqTree(app, "shop")).map((n) => n.kind)).toEqual(["system", "page", "feature"]);
  });

  it("links requirements across businesses and checks both spaces", async () => {
    const amount = (await reqTree(app, "shop")).find((n) => n.kind === "feature")!;
    const pay = (await save([{ op: "add", key: "refundApi", space: "pay", kind: "feature", title: "原路退款接口按行退款" }], owner, { ...open, defaultSpace: "pay" })).keys.refundApi;
    await expect(() => save([{ op: "add", parent: amount.id, space: "pay", kind: "test", title: "x" }])).rejects.toThrow(/跨业务的关系用 link/);
    await save([{ op: "link", id: amount.id, to: pay, note: "按行退款依赖支付侧接口" }]);
    expect((await reqDetail(app, amount.id)).links).toEqual([expect.objectContaining({ direction: "out", note: "按行退款依赖支付侧接口", other: expect.objectContaining({ id: pay, spaceId: "pay" }) })]);
    expect((await reqDetail(app, pay)).links[0]).toMatchObject({ direction: "in", other: { id: amount.id } });
    const denied = { ...open, canRead: (id: string) => { if (id === "pay") throw new Error("不能访问空间 pay"); } };
    await expect(() => save([{ op: "unlink", id: amount.id, to: pay }], owner, denied)).rejects.toThrow(/pay/);
  });

  it("goes with an item into delegation briefs, with business changes and per-round states", async () => {
    const amount = (await reqTree(app, "shop")).find((n) => n.kind === "feature")!;
    const page = (await reqTree(app, "shop")).find((n) => n.kind === "page")!;
    const item = await upsertItem(app, undefined, { spaceId: "shop", title: "退款只退未发货的行", kind: "todo" }, "user");
    await addLocalMaterials(app, item.id, [{ kind: "req", ref: `req:${page.id}` }], "owner", "user");
    const since = new Date(Date.now() - 60_000).toISOString();
    await recordReqStatus(app, "r-demo", 1, [{ req: amount.id, status: "partial", locations: [{ file: "refund.ts", start: 1, end: 3 }] }, { status: "extra" }]);
    const brief = await materialsBrief(app, item.id, "owner", { since });
    expect(brief).toContain(`[功能 ${amount.id}] 退款金额只算未发货的商品行（上一次评审：部分实现）`);
    expect(brief).toContain("验收：部分发货只退未发货部分，运费不退");
    expect(brief).toMatch(/业务变更（上一轮之后）[\s\S]*运营决定运费一律不退/);
    expect(brief).toMatch(/关联的其他业务[\s\S]*空间 pay/);
    expect((await reqDetail(app, amount.id)).state).toMatchObject({ runId: "r-demo", status: "partial" });
  });

  it("交办材料里的关联需求遵守本轮空间范围和成员权限", async () => {
    await createUser(app, { id: "lin", name: "小林" });
    await addMember(app, "shop", "lin", "editor");
    const nodes = (await save([
      { op: "add", key: "from", title: "会员页" },
      { op: "add", key: "to", space: "pay", title: "余额核对" },
      { op: "link", id: "$from", to: "$to", note: "联调日期待定" },
    ])).keys;
    for (const userId of ["owner", "lin"]) {
      const item = await upsertItem(app, undefined, { title: "核对会员", userId, spaceId: "shop" });
      await addLocalMaterials(app, item.id, [{ kind: "req", ref: nodes.from }], userId);
      const brief = await materialsBrief(app, item.id, userId);
      expect(brief).toContain("会员页");
      if (userId === "owner") expect(brief).toContain("余额核对");
      else expect(brief).not.toMatch(/余额核对|联调日期待定/);
      expect(await materialsBrief(app, item.id, userId, { spaces: ["shop"] })).not.toMatch(/余额核对|联调日期待定/);
    }
  });

  it("is read and written through tools inside the caller's spaces", async () => {
    const ctx: ToolContext = { userId: "owner", app, runId: null, spaceId: "shop", spaces: ["shop"], tools: null, actor: "agent", agentProfile: "req-splitter" };
    const tree = await callTool(ctx, "req_tree", {});
    expect(tree.text).toMatch(/\[系统 q\w+\] 示例商城后台/);
    const sys = (await reqTree(app, "shop"))[0];
    const added = await callTool(ctx, "save_requirements", { ops: [{ op: "add", key: "list", parent: sys.id, kind: "page", title: "退款列表页" }, { op: "add", parent: "$list", title: "按退款原因筛选" }] });
    expect(added.isError).toBeFalsy();
    expect(added.text).toMatch(/待本人确认/);
    const filter = (await reqTree(app, "shop")).find((n) => n.title === "按退款原因筛选")!;
    expect(filter).toMatchObject({ kind: "feature", confirmed: false });
    expect((await callTool(ctx, "save_requirements", { ops: [{ op: "edit", id: filter.id, title: "x" }] })).text).toMatch(/缺少 change/);
    const pay = (await reqTree(app, "pay"))[0];
    expect((await callTool(ctx, "req_read", { id: pay.id })).text).toMatch(/不能访问空间 pay/);
    const read = await callTool(ctx, "req_read", { id: filter.id });
    expect(read.text).toMatch(/时间线[\s\S]*新建（req-splitter）/);
    const found = await callTool(ctx, "search", { query: "退款原因筛选", kinds: ["requirements"] });
    expect(found.text).toContain(`需求点 ${filter.id}`);
  });

  it("shows the owner's corrections of what an Agent wrote, for the next split and the coach", async () => {
    const agent: ReqWriter = { by: "agent", label: "req-splitter", runId: "r-split" };
    const k = (await save([{ op: "add", key: "p", space: "shop", kind: "page", title: "优惠券页" }, { op: "add", key: "a", parent: "$p", title: "优化领券" }, { op: "add", parent: "$p", title: "多余的点" }], agent)).keys;
    const extra = (await reqTree(app, "shop")).find((n) => n.title === "多余的点")!;
    await save([{ op: "edit", id: k.a, change: "correct", title: "每人每天最多领 3 张" }, { op: "delete", id: extra.id, change: "correct", reason: "PRD 没有这条" }, { op: "confirm", id: k.p }]);
    const forRun = await ownerCorrections(app, { runId: "r-split" });
    const text = forRun.lines.join("\n");
    expect(text).toMatch(/功能（在「优惠券页」下）「优化领券」：标题「优化领券」→「每人每天最多领 3 张」/);
    expect(text).toMatch(/删掉了功能（在「优惠券页」下）「多余的点」（PRD 没有这条）/);
    expect(forRun.confirmed).toBeGreaterThan(0);
    expect((await ownerCorrections(app, { spaceId: "shop" })).lines.length).toBeGreaterThanOrEqual(2);
    // An Agent fixing it on the owner's word counts too, and says who; the writer's own edits do not.
    await save([{ op: "edit", id: k.a, change: "correct", acceptance: "第 4 张提示今日已领完" }], { by: "agent", label: "peer:laptop" });
    await save([{ op: "edit", id: k.p, change: "correct", title: "优惠券领取页" }], agent);
    const again = (await ownerCorrections(app, { runId: "r-split" })).lines.join("\n");
    expect(again).toMatch(/peer:laptop 按本人要求 功能.*验收改为：第 4 张提示今日已领完/);
    expect(again).not.toMatch(/「优惠券页」：标题/);
  });

  it("改上级类型和恢复节点也不能把测试点放在页面下", async () => {
    const { keys } = await save([
      { op: "add", key: "feature", kind: "feature", title: "登录校验" },
      { op: "add", key: "test", kind: "test", parent: "$feature", title: "密码错误" },
    ]);
    const retype = { op: "edit", id: keys.feature, kind: "page", change: "correct" } as const;
    await expect(() => save([retype])).rejects.toThrow(/测试点不能放在/);
    expect((await findReq(app, keys.feature))?.kind).toBe("feature");
    await save([retype, { op: "delete", id: keys.test, change: "correct" }]);
    await expect(() => save([{ op: "restore", id: keys.test }])).rejects.toThrow(/测试点不能放在/);
    expect((await findReq(app, keys.test))?.status).toBe("deleted");
  });
});
