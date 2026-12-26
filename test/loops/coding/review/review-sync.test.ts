import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { testApp } from "../../../helpers.ts";
import { answerAsk } from "../../../../src/kernel/asks/asks.ts";
import { createRun, setRunOutput } from "../../../../src/kernel/agent/run/runs.ts";
import { recordReview } from "../../../../src/loops/coding/review/review.ts";
import { recordPrior } from "../../../../src/loops/coding/review/rereview.ts";
import { offerReviewPublish, refreshThreads, reviewSyncView } from "../../../../src/loops/coding/review/review-sync.ts";
import { run, all } from "../../../../src/core/db.ts";
import { upsertItem } from "../../../../src/context/items/store.ts";
import { registerObject } from "../../../../src/kernel/modules/plugins/catalog/objects.ts";
import { registerProcessHooks } from "../../../../src/kernel/modules/plugins/hooks/process-hooks.ts";
import { manifestSchema } from "../../../../src/kernel/modules/plugins/registry.ts";
import type { ReviewProvider } from "../../../../src/kernel/modules/plugins/types.ts";

let app: Awaited<ReturnType<typeof testApp>>, id: string, item: string;
let undo: (() => void)[];
const publish = vi.fn<ReviewProvider["publish"]>();
const readThread = vi.fn<ReviewProvider["readThread"]>();
const resolve = vi.fn<NonNullable<ReviewProvider["resolve"]>>();
function provider(resolves = true) {
  registerProcessHooks(manifestSchema.parse({ id: "demo", name: "示例", permissions: { reviewProvider: true } }), undo)
    .reviewProvider({ id: "review", objectKind: "pr", label: "合并请求", publish, readThread, resolve: resolves ? resolve : undefined });
}
beforeEach(async () => {
  app = await testApp();
  item = (await upsertItem(app, undefined, { spaceId: "personal", title: "修复" })).id;
  id = (await createRun(app, { userId: "owner", kind: "code", title: "评审", spaceId: "personal", input: { itemId: item } })).id;
  undo = [registerObject("demo",{ kind: "pr", label: "合并请求", final: [], statuses: { open: "进行中" }, match: () => null, read: async () => { throw Error(); } })];
  await run(app.db,"insert into flow_objects(id,kind,key,title,status,link,changed_at,updated_at) values('obj','demo:pr','pr-1','项目 A','open','https://example.org/pr','a','a')");
  await run(app.db,"insert into item_materials(item_id,kind,ref,created_at) values(?,'object','obj','a')",item);
  await setRunOutput(app,id,{ reviewHeads: { personal: "a".repeat(40) } });
  await recordReview(app,{ codeRunId:id, round:1, check:"reviewer", verdict:"changes_requested", summary:"问题", findings:[1,2,3,4].map(line =>
    ({ title: "问题" + line, severity:"major", detail:"说明", file:"a.ts", line, ...(line === 2 ? { side: "LEFT" as const, startLine: 1 } : {}), suggestion:"修改", confidence:"high", evidence:[] })) });
  publish.mockReset().mockImplementation(async (_ctx, req) => ({ id:String(req.findingId),url:"https://example.org/comment/" + req.findingId }));
  readThread.mockReset().mockResolvedValue({ state:"open" });
  resolve.mockReset().mockResolvedValue({ state:"resolved" });
});
afterEach(() => { for (const fn of undo.reverse()) fn(); app.db.close(); });
const done = () => setRunOutput(app,id,{ reviewStage:"done", reviewLead:{ round:1 } });
const view = () => reviewSyncView(app,id,"owner");
const yes = (ask: string) => answerAsk(app,ask,{ by:"owner",choice:0 });

it("本人确认后逐条发送，只重试失败的问题，原评论与失效锚点保留",async () => {
  provider();
  await run(app.db,`update review_findings set external='{"url":"https://example.org/manual","state":"open"}' where line=4`);
  publish.mockRejectedValueOnce(new Error("失败")).mockRejectedValueOnce(Object.assign(new Error("行已移动"),{ code:"REVIEW_ANCHOR_OUTDATED" }));
  await done();
  expect((await view()).pending).toHaveLength(1);
  const ask = (await view()).pending[0].id;
  await expect(answerAsk(app,ask,{ by:"member",choice:0 })).rejects.toThrow("本人");
  expect(publish).not.toHaveBeenCalled();
  await yes(ask);
  expect((await view()).findings.map(f => f.external?.delivery)).toEqual(["failed","relocate","published",undefined]);
  const retry = (await offerReviewPublish(app,id,{ object:"obj",findings:[(await view()).findings[0].id] }))!;
  await yes(retry.askId);
  expect(publish).toHaveBeenCalledTimes(4);
  expect(publish.mock.calls[0][0].idempotencyKey).toEqual(publish.mock.calls[3][0].idempotencyKey);
  expect(await all(app.db,"select id from audit_events where action='review.publish'")).toHaveLength(4);
});

it.each([true,false])("平台回复和结束写回，复审后按提供者能力确认结束 %s",async resolves => {
  provider(resolves);
  app.config.plugins.eventSpaces = { demo:["personal"] };
  await run(app.db,"insert into plugin_subscriptions values('demo','demo:listener','finding.thread')");
  await done();
  await yes((await view()).pending[0].id);
  const reply = { author:"作者",at:"2026-10-01T00:00:00Z",summary:"已调整" };
  readThread.mockResolvedValueOnce({ state:"replied",reply }).mockResolvedValueOnce({ state:"resolved" });
  expect(await refreshThreads(app,{ object:"obj" })).toEqual({ refreshed:4,failed:0 });
  expect((await view()).findings[0].external).toMatchObject({ state:"replied",reply });
  expect(await all(app.db,"select id from plugin_events")).toHaveLength(2);
  expect(await all(app.db,"select seq from run_events where type='finding.thread'")).toHaveLength(2);
  const next = await createRun(app,{ userId: "owner", kind:"code",spaceId:"personal",title:"复审",input:{ itemId:item,rereviewOf:id } });
  await recordPrior(app,next.id,[{id:(await view()).findings[0].id,status:"fixed"}]);
  const pending = (await reviewSyncView(app,next.id,"owner")).pending;
  expect(pending).toHaveLength(resolves ? 1 : 0);
  expect(resolve).not.toHaveBeenCalled();
  if (resolves) {
    await yes(pending[0].id);
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(await all(app.db,"select id from audit_events where action='review.resolve'")).toHaveLength(1);
    expect((await view()).findings[0].external?.state).toBe("resolved");
  }
});

it.each(["item","object"])("缺少关联 %s 时不生成发布卡",async what => {
  provider();
  if (what === "item") await run(app.db,"update runs set input='{}' where id=?",id);
  else await run(app.db,"delete from item_materials where item_id=?",item);
  await done();
  expect((await view()).pending).toEqual([]);
});

it("多个对象时只发本人在卡片里选中的对象与问题",async () => {
  provider();
  await run(app.db,"insert into flow_objects(id,kind,key,title,status,link,changed_at,updated_at) values('two','demo:pr','pr-2','项目 B','open','https://example.org/pr2','a','a')");
  await run(app.db,"insert into item_materials(item_id,kind,ref,created_at) values(?,'object','two','a')",item);
  await done();
  const fid = (await view()).findings[1].id;
  await answerAsk(app,(await view()).pending[0].id,{by:"owner",value:{object:"2. 项目 B",findings:{[fid]:{choice:"发布"}}}});
  expect(publish).toHaveBeenCalledTimes(1);
  expect(publish.mock.calls[0][1]).toMatchObject({findingId:fid,objectKey:"pr-2",anchor:{side:"LEFT",startLine:1,line:2}});
});

it("平台先结束讨论时撤回尚未确认的结束卡",async () => {
  provider();
  await done();
  await yes((await view()).pending[0].id);
  const next = await createRun(app,{userId:"owner",kind:"code",spaceId:"personal",title:"复审",input:{itemId:item,rereviewOf:id}});
  await recordPrior(app,next.id,[{id:(await view()).findings[0].id,status:"fixed"}]);
  readThread.mockResolvedValue({state:"resolved"});
  await refreshThreads(app,{object:"obj"});
  expect((await reviewSyncView(app,next.id,"owner")).pending).toEqual([]);
  expect(resolve).not.toHaveBeenCalled();
});

it("网页可读状态、请求发布、结束及立即刷新，成员和 Agent 工具均不能确认外部写入",async () => {
  provider();
  await done();
  const { startServer } = await import("../../../../src/app/http/server.ts");
  const { createUser, createApiToken } = await import("../../../../src/core/users.ts");
  const { toolList } = await import("../../../../src/agents/tools.ts");
  const server = await startServer(app,{ port:0, quiet:true });
  try {
    const base = "/api/runs/" + id + "/review-sync";
    const status = (await server.inject(base)).json();
    expect(status.objects[0]).toMatchObject({id:"obj",provider:"demo:review"});
    const fid = status.findings[0].id;
    const payload = { object:"obj", findings:[fid] };
    await createUser(app,{id:"member",name:"成员"});
    const headers = { authorization:"Bearer " + await createApiToken(app,"member","test") };
    expect((await server.inject({method:"POST",url:base + "/publish",headers,payload})).statusCode).toBeGreaterThanOrEqual(400);
    const ask = (await server.inject({method:"POST",url:base + "/publish",payload})).json();
    expect(ask.state).toBe("pending");
    expect(publish).not.toHaveBeenCalled();
    await yes(ask.askId);
    expect((await server.inject({method:"POST",url:base + "/refresh"})).json()).toEqual({refreshed:1,failed:0});
    await run(app.db,"update review_findings set resolution='fixed' where id=?",fid);
    expect((await server.inject({method:"POST",url:base + "/resolve",payload:{findings:[fid]}})).json().state).toBe("pending");
    expect(resolve).not.toHaveBeenCalled();
    expect(toolList().map(t => t.name)).not.toEqual(expect.arrayContaining(["review_publish"]));
  } finally { await server.close(); }
});
