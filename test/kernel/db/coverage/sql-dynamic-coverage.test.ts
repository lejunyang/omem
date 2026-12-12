import { afterEach, expect, it } from "vitest";
import { rmSync } from "node:fs";
import { testApp } from "../../../helpers.ts";
import { run } from "../../../../src/core/db.ts";
import { dreamFolders } from "../../../../src/context/memory/dream-consolidate.ts";
import { seesProgress } from "../../../../src/loops/chat/live-progress.ts";
import { listReplays } from "../../../../src/loops/improve/replay.ts";
import { skillTried } from "../../../../src/loops/improve/replay-skills.ts";
import { profileCoverage } from "../../../../src/context/sources/profile-coverage.ts";
import { recallStats, memoriesWithRecall } from "../../../../src/context/memory/recall-stats.ts";
import { visibleMemories, sourceRows } from "../../../../src/loops/improve/replay-view.ts";
import { organizedChats } from "../../../../src/context/sources/intake/chat-brief.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { anchorSummary } from "../../../../src/context/sources/links/cite-anchors.ts";
import { existingWrites } from "../../../../src/context/wiki/distill.ts";
import { openPrior, judgedIn } from "../../../../src/loops/coding/review/rereview.ts";
import { itemRuns } from "../../../../src/context/items/members/places.ts";
import { upsertItem } from "../../../../src/context/items/store.ts";

const apps: ReturnType<typeof testApp>[] = [];
const fixture = () => { const app = testApp(); apps.push(app); return app; };
afterEach(() => { for (const app of apps.splice(0)) { app.db.close(); rmSync(app.home, { recursive: true, force: true }); } });
const at = "2026-01-01T00:00:00.000Z";
function memory(app: ReturnType<typeof testApp>, id: string, kind = "experience", status = "active") {
  run(app.db, `insert into memories(id,space_id,kind,subject,content,status,agent,folder,created_at,updated_at)
    values(?,'personal',?,?,'示例经验',?,'assistant','example',?,?)`, id, kind, id, status, at, at);
}

it("事项运行在事项、会话和群聊范围重复命中时只返回一行，优先事项来源", () => {
  const app = fixture();
  const item = upsertItem(app, undefined, { title: "示例事项" }, "user");
  run(app.db, "insert into runs(id,kind,status,user_id,title,input,output,created_at) values('example-run','ask','running','owner','示例运行','{}','{}',?)", at);
  run(app.db, "insert into run_scope(run_id,kind,key,at) values('example-run','item',?,?)", item.id, at);
  const check = (shared = false) => expect(itemRuns(app, item.id, "owner", shared).map(r => ({ id: r.id, via: r.via }))).toEqual([{ id: "example-run", via: "item" }]);
  check(); check(true);
  run(app.db, "insert into item_materials(item_id,kind,ref,created_at) values(?,'conversation','example-conversation',?)", item.id, at);
  run(app.db, "insert into run_scope(run_id,kind,key,at) values('example-run','conversation','example-conversation',?)", at);
  check();
  const source = upsertSource(app, { spaceId: "personal", kind: "chat", uri: "lark:oc_example", title: "示例群聊", text: "示例消息" });
  run(app.db, "insert into item_materials(item_id,kind,ref,created_at) values(?,'source',?,?)", item.id, source.id, at);
  run(app.db, "insert into run_scope(run_id,kind,key,at) values('example-run','chat','oc_example',?)", at);
  check();
});

it("经验目录的全空间与限定空间查询返回同一组样本，空范围返回空", () => {
  const app = fixture(); app.config.dream.consolidate.min = 2;
  for (const id of ["example-a", "example-b"]) memory(app, id);
  const all = dreamFolders(app), scoped = dreamFolders(app, ["personal"]);
  expect(all).toEqual(scoped);
  expect(all).toMatchObject([{ profile: "assistant", folder: "example", count: 2 }]);
  expect(all[0].subjects.sort()).toEqual(["example-a", "example-b"]);
  expect(dreamFolders(app, [])).toEqual([]);
  expect(dreamFolders(app, ["missing"])).toEqual([]);
});

it("召回统计排除整理用途和失效记忆，排序保留偏好与未召回的区别", () => {
  const app = fixture(); memory(app, "used"); memory(app, "never"); memory(app, "standing", "preference"); memory(app, "inactive", "experience", "superseded");
  run(app.db, `insert into memory_recalls(memory_id,run_id,via,purpose,used,at) values
    ('used','example-run','recall','answer',1,?),('used','upkeep-run','lesson','upkeep',0,?)`, at, at);
  expect(recallStats(app)).toMatchObject({ total: 3, standing: 1, recalled: 1, neverRecalled: 1, totalRecalls: 1, usedRecalls: 1, upkeepRecalls: 1 });
  expect(recallStats(app, { spaceId: "personal", includeInactive: true }).total).toBe(4);
  expect(recallStats(app, { spaceId: "missing" }).total).toBe(0);
  expect(memoriesWithRecall(app).map(m => m.id)[0]).toBe("used");
  expect(memoriesWithRecall(app, { sort: "never" }).map(m => m.id)).toEqual(["never", "used"]);
  expect(memoriesWithRecall(app, { sort: "unused", spaceId: "personal" }).map(m => m.id).sort()).toEqual(["never", "standing", "used"]);
  expect(memoriesWithRecall(app, { sort: "recent", limit: 1 }).map(m => m.id)).toEqual(["used"]);
});

it("运行可见性按空间筛选；回放时间筛选和技能试用按原运行筛选", () => {
  const app = fixture();
  run(app.db, "insert into runs(id,kind,space_id,status,title,scope,created_at) values('example-run','ask','personal','done','示例','[\"personal\"]',?)", at);
  expect(seesProgress(app, "example-run", { user: "owner", spaces: ["personal"] })).toBe(true);
  expect(seesProgress(app, "example-run", { user: "owner", spaces: [] })).toBe(false);
  run(app.db, `insert into replays(id,signal,axis,as_of,base_run_id,at,status,variant)
    values('example-replay','normal','K1',?,'example-run',?,'done','{"candidateId":"example-skill"}')`, at, at);
  expect(listReplays(app).map(r => r.id)).toEqual(["example-replay"]);
  expect(listReplays(app, { since: "2026-01-02", limit: 1 })).toEqual([]);
  expect(skillTried(app, "example-skill")).toBe(true);
  expect(skillTried(app, "example-skill", "example-run")).toBe(true);
  expect(skillTried(app, "example-skill", "other-run")).toBe(false);
});

it("档案覆盖报告在当前表结构下读取空库，计数保持零", () => {
  expect(profileCoverage(fixture(), { now: Date.parse(at) })).toMatchObject({
    chats: { active: 0, withFindings: 0 }, people: { dealtWith: 0 }, facts: { current: 0, retracted: 0, revised: 0 },
  });
});

it("回放读到去重材料；记忆排除名单和时间截点在生产查询中生效", () => {
  const app = fixture(); memory(app, "early"); memory(app, "excluded");
  expect([...visibleMemories(app, { asOf: "2026-01-02", memoryFilter: { exclude: ["excluded"] } }, ["early", "excluded"])]).toEqual(["early"]);
  expect([...visibleMemories(app, { asOf: "2025-12-31" }, ["early"])]).toEqual([]);
  const source = upsertSource(app, { spaceId: "personal", kind: "doc", uri: "example:doc", title: "示例文档", text: "示例正文" });
  expect([...sourceRows(app, [source.id, source.id]).keys()]).toEqual([source.id]);
  expect(sourceRows(app, ["missing"]).size).toBe(0);
});

it("聊天整理缺口和工作材料归属只统计对应来源，空锚点汇总保持空", () => {
  const app = fixture();
  upsertSource(app, { spaceId: "personal", kind: "chat", uri: "example:chat", title: "示例讨论", text: "示例消息" });
  const work = upsertSource(app, { spaceId: "personal", kind: "work", uri: "example:work", title: "示例工作记录", text: "示例记录", meta: { links: { item: "example-item" } } });
  expect(organizedChats(app, ["personal"])).toEqual({ ids: [], without: 1 });
  expect(organizedChats(app, ["missing"])).toEqual({ ids: [], without: 0 });
  expect(existingWrites(app, { item: "example-item" })).toEqual({ files: [work.id] });
  expect(existingWrites(app, { item: "other-item" })).toEqual({});
  expect(anchorSummary(app, ["page:personal/example"], ["personal"])).toEqual({});
  expect(anchorSummary(app, ["page:personal/example"], null)).toEqual({});
});

it("复审读取旧问题时保留未结束的问题，已判断结果只归当前复审", () => {
  const app = fixture();
  run(app.db, `insert into runs(id,kind,space_id,status,title,input,created_at) values
    ('prior-run','code','personal','done','旧评审','{}',?),
    ('current-run','code','personal','done','新评审','{"rereviewOf":"prior-run"}',?)`, at, at);
  run(app.db, "insert into reviews(id,code_run_id,check_name,verdict,created_at) values('prior-review','prior-run','example','issues',?)", at);
  run(app.db, `insert into review_findings(review_id,severity,title,state,resolution,checked_run) values
    ('prior-review','normal','待核对','accepted',null,null),
    ('prior-review','normal','已经修好','accepted','fixed','current-run')`);
  expect(openPrior(app, "current-run").map(f => f.title)).toEqual(["待核对"]);
  expect(openPrior(app, "current-run", { judgedHere: true }).map(f => f.title)).toEqual(["待核对", "已经修好"]);
  expect(judgedIn(app, "current-run").map(f => f.title)).toEqual(["已经修好"]);
});
