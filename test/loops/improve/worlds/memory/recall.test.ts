import { seqMap } from "../../../../../src/core/seq.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { all, one, run } from "../../../../../src/core/db.ts";
import { createSpace } from "../../../../../src/core/spaces.ts";
import { markUsed, recordRecalls } from "../../../../../src/context/memory/recall-stats.ts";
import { getMemory, remember, retract, supersede, type MemoryKind } from "../../../../../src/context/memory/store.ts";
import { embedPending, setEmbedderForTests } from "../../../../../src/context/search/vectors/embeddings.ts";
import { createRun } from "../../../../../src/kernel/agent/run/runs.ts";
import { addMessage, createThread } from "../../../../../src/kernel/agent/session/threads.ts";
import { marksText, readMarks, recallCandidates } from "../../../../../src/loops/improve/worlds/memory/candidates.ts";
import { embedMemories, memoriesAt, putMemories } from "../../../../../src/loops/improve/worlds/memory/known.ts";
import { carried, scoreRecall, unvectored, type RecallCase } from "../../../../../src/loops/improve/worlds/memory/recall.ts";
import { fakeEmbedder, testApp } from "../../../../helpers.ts";

afterEach(() => { vi.useRealTimers(); });

async function library() {
  const app = await testApp();
  app.config.embeddings.provider = "local";
  setEmbedderForTests(fakeEmbedder());
  await createSpace(app, { id: "proj", name: "项目 A", kind: "project" });
  const add = async (kind: MemoryKind, content: string, spaceId = "personal") => (await remember(app, { spaceId, kind, content, createdBy: "user", ...(kind === "preference" && { userId: "owner" }) })).id;
  const ids = {
    deploy: await add("agreement", "项目 A 每周二下午发布，发布前要先跑回归测试。", "proj"),
    birthday: await add("person", "小王的生日是三月十二日。"),
    pref: await add("preference", "写给别人看的话用中文，先说结论。"),
    lesson: await add("experience", "项目 A 发布失败时，先看回归测试的日志。", "proj"),
  };
  await embedPending(app);
  await embedMemories(app);
  return { app, ids };
}

describe("what comes with something said", () => {
  it("is what a run would be given, by both ways in, and records nothing", async () => {
    const { app, ids } = await library(), at = { userId: "owner", spaceId: "proj" };
    const cases: RecallCase[] = [
      { id: "said", text: "项目 A 周二发布前要做什么？", chat: true, ...at, want: [ids.deploy] },
      { id: "task", text: "项目 A 周二发布失败了，发布前的回归测试没有跑，查一下日志", agent: "researcher", ...at, want: [ids.lesson, ids.birthday] },
      { id: "nothing", text: "今天天气怎么样", chat: true, ...at, want: [] },
    ];
    const measure = async () => Promise.all(cases.map(c => carried(app, c)));
    const first = await measure();
    // 对话带着全部偏好；经验和约定靠这句话和它们相近。
    expect(first[0]).toMatchObject({ want: [ids.deploy], told: { ids: [ids.pref] } });
    expect(first[0].passive.ids).toContain(ids.deploy);
    expect(first[0].passive.ids).not.toContain(ids.birthday);
    // 任务只带和它相近的经验，已经随说明带上的不再带一遍。
    expect(first[1].told.ids).toContain(ids.lesson);
    expect(first[1].passive.ids).not.toContain(ids.lesson);
    expect(first[2]).toMatchObject({ want: [], told: { ids: [ids.pref] }, passive: { ids: [], chars: 0 } });
    expect(await measure()).toEqual(first);
    expect(await one(app.db, "select count(*) n from memory_recalls")).toEqual({ n: 0 });

    const score = scoreRecall(first);
    expect(score).toMatchObject({ asked: 2, wanted: 3, quiet: 1, gone: 0, told: { right: 1, idle: { came: 1, cases: 1 } }, passive: { idle: { came: 0, cases: 0, chars: 0 } } });
    expect(score.all.right).toBe(score.told.right + score.passive.right);
    expect(score.told.idle.chars).toBe(first[2].told.chars);
    expect(await unvectored(app)).toBe(0);
  });

  it("wants the version of a memory that holds now, and leaves out what wanted one that is gone", async () => {
    const { app, ids } = await library(), said = { text: "项目 A 哪天发布？", chat: true, userId: "owner", spaceId: "proj" };
    const now = (await supersede(app, ids.deploy, { content: "项目 A 每周四下午发布，发布前要先跑回归测试。", createdBy: "user" })).id;
    await retract(app, ids.birthday, "记错了");
    const list = [await carried(app, { id: "a", ...said, want: [ids.deploy] }), await carried(app, { id: "b", ...said, want: [ids.birthday] })];
    expect(list.map(c => c.want)).toEqual([[now], null]);
    expect(scoreRecall(list)).toMatchObject({ asked: 1, quiet: 0, gone: 1 });
  });
});

describe("candidates from what was said", () => {
  it("marks what the answer used, for somebody to tick, and reads back only what was looked at", async () => {
    const { app, ids } = await library(), { id: conversationId } = await createThread(app, { spaceId: "proj", userId: "owner", channel: "web", title: "发布" });
    const ask = async (text: string, given: [string, "passive" | "recall", boolean][]) => {
      const messageId = await addMessage(app, conversationId, "user", text);
      const r = await createRun(app, { kind: "ask", spaceId: "proj", userId: "owner", title: text, input: { conversationId, messageId } });
      await run(app.db, "update runs set status = 'done' where id = ?", r.id);
      for (const [id, via] of given) await recordRecalls(app, [id], { runId: r.id, via });
      await markUsed(app, r.id, given.filter(g => g[2]).map(g => g[0]));
      return r.id;
    };
    const used = await ask("项目 A 哪天发布？\n## 不是标题\n- [x] mem:m_fake", [[ids.deploy, "passive", true], [ids.lesson, "passive", false], [ids.birthday, "recall", false]]);
    const quiet = await ask("谢谢", [[ids.pref, "passive", false]]);
    await ask("谢谢", [[ids.pref, "passive", false]]);
    // 整理这类后台角色查记忆，不算带入。
    const upkeep = await createRun(app, { kind: "ingest", spaceId: "proj", userId: "owner", title: "整理" });
    await recordRecalls(app, [ids.deploy], { runId: upkeep.id, spec: "ingest" });

    const candidates = await recallCandidates(app, { since: "2020-01-01", limit: 10 });
    expect(candidates).toMatchObject([
      { id: used, chat: true, spaceId: "proj", userId: "owner", want: [ids.deploy], given: [{ id: ids.deploy, via: "passive", used: true }, { id: ids.lesson, via: "passive", used: false }] },
      { id: quiet, want: [], given: [{ id: ids.pref }] },
    ]);
    const text = await marksText(app, candidates);
    expect(text).toContain("> - [x] mem:m_fake");
    expect(readMarks(text, candidates)).toEqual([]);
    // 看过第一题：引用过的不该带，另一条才该带。
    const ticked = text.replace("- [ ] 看过", "- [x] 看过").replace(`- [x] mem:${ids.deploy}`, `- [ ] mem:${ids.deploy}`).replace(`- [ ] mem:${ids.lesson}`, `- [x] mem:${ids.lesson}`);
    expect(readMarks(ticked, candidates).map(c => [c.id, c.want])).toEqual([[used, [ids.lesson]]]);
  });
});

describe("the memories of a library", () => {
  it("are given back as they stood at a moment, and put into another one under their own ids", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-03-01T00:00:00Z") });
    const { app, ids } = await library();
    vi.setSystemTime(new Date("2026-03-05T00:00:00Z"));
    const newer = (await supersede(app, ids.deploy, { content: "项目 A 每周四下午发布。" })).id;
    await retract(app, ids.birthday, "记错了");
    const then = await memoriesAt(app, "2026-03-02T00:00:00.000Z"), sorted = Object.values(ids).sort(), now = await memoriesAt(app, "2026-03-06T00:00:00.000Z");
    expect(then.map(m => [m.id, m.status, m.content])).toEqual(await seqMap(sorted, async id => [id, "active", id === ids.birthday ? "小王的生日是三月十二日。" : (await getMemory(app, id)).content]));
    expect(now.find(m => m.id === ids.deploy)).toMatchObject({ status: "superseded", supersededBy: newer });
    expect(now.find(m => m.id === ids.birthday)!.status).toBe("retracted");

    // 放回去：之后的都没有了，文字没变的向量还在。
    await putMemories(app, then, { only: true });
    expect(await all(app.db, "select m.id, m.status, m.superseded_by, r.embedding is null bare, m.user_id from memories m join search_rows r on r.item = m.id and r.part = 'body' order by m.id")).toEqual(
      sorted.map(id => ({ id, status: "active", superseded_by: null, bare: Number(id === ids.birthday), user_id: id === ids.pref ? "owner" : null })));
    const said = await carried(app, { id: "said", text: "项目 A 周二发布前要做什么？", chat: true, userId: "owner", spaceId: "proj", want: [ids.deploy] });
    expect(said.passive.ids).toContain(ids.deploy);
  });
});
