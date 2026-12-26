import { describe, expect, it, vi } from "vitest";
import { run } from "../../../../../src/core/db.ts";
import { appendToSource, upsertSource } from "../../../../../src/context/sources/store.ts";
import type { MemoryChanges, Written } from "../../../../../src/loops/improve/worlds/jobs/memory-write.ts";
import type { ReviewedMemory, Verdict } from "../../../../../src/loops/improve/worlds/jobs/memory-review.ts";
import type { Known } from "../../../../../src/loops/improve/worlds/memory/known.ts";
import { figures, renderReport, summarize, type Measured } from "../../../../../src/loops/improve/worlds/memory/report.ts";
import { reviewItems, scoreReview, spoil, SPOILS } from "../../../../../src/loops/improve/worlds/memory/spoil.ts";
import { markByWords, materialDays, runTimeline, scoreExams, type ExamQuestion, type Steps } from "../../../../../src/loops/improve/worlds/memory/timeline.ts";
import { scoreWrites, type Expected } from "../../../../../src/loops/improve/worlds/memory/writes.ts";
import { testApp } from "../../../../helpers.ts";

const wrote = (id: string, content: string, more: Partial<Written> = {}): Written => ({ id, spaceId: "proj", kind: "agreement", subject: "", content, sourceRefs: [], cites: [{ uri: "群聊", from: 3, to: 3, text: "" }], ...more });
const nothing: MemoryChanges = { known: [], written: [], corrected: [], retracted: [], refused: [] };

describe("what was written against what should have been", () => {
  const expected: Expected[] = [
    { id: "release", want: "must", text: "项目 A 每周四发布", has: ["项目 A", "周四"], kind: "agreement", spaceId: "proj", lines: [{ uri: "群聊", from: 3, to: 4 }] },
    { id: "owner", want: "must", text: "发布由小王负责", has: ["小王"] },
    { id: "room", want: "may", text: "例会在三楼会议室开", has: ["三楼"], kind: "fact", lines: [{ uri: "群聊", from: 9, to: 9 }] },
    { id: "lunch", want: "no", text: "中午一起吃面", has: ["吃面"] },
  ];

  it("counts what is missing, uncalled for, said twice, of the wrong kind, in the wrong space, or resting on the wrong lines", async () => {
    const { score, cases } = await scoreWrites([{ case: { id: "c", expected }, changes: { ...nothing, written: [
      wrote("m1", "项目 A 每周四发布。"), wrote("m2", "项目 A 的发布日是周四。"), wrote("m3", "例会在三楼开。", { spaceId: "personal" }),
      wrote("m4", "小李中午想吃面。"), wrote("m5", "群里有人问了网络。", { cites: [] })] } }]);
    expect(score).toMatchObject({ must: { of: 2, right: 1 }, written: { of: 5, right: 2, banned: 1, extra: 1, again: 1 }, kind: { of: 2, right: 1 }, space: { of: 1, right: 1 }, lines: { of: 2, right: 1, none: 0 } });
    expect(cases[0]).toMatchObject({ missed: ["owner"], again: ["m2"], banned: ["m4"], extra: ["m5"], faults: [{ expected: "room", memory: "m3", what: "kind" }, { expected: "room", memory: "m3", what: "lines" }] });
  });

  it("goes by the likeness of the texts when no words were given, or by who is asked", async () => {
    const plain: Expected[] = [{ id: "release", want: "must", text: "项目 A 每周四下午发布，发布前跑回归测试" }];
    const answers = (content: string) => [{ case: { id: "c", expected: plain }, changes: { ...nothing, written: [wrote("m1", content)] } }];
    expect((await scoreWrites(answers("项目 A 每周四下午发布，发布前先跑回归测试。"))).score.must.right).toBe(1);
    expect((await scoreWrites(answers("上线日改成礼拜四。"))).score.must.right).toBe(0);
    expect((await scoreWrites(answers("上线日改成礼拜四。"), async () => true)).score.must.right).toBe(1);
  });

  it("tells a correction from two versions side by side, and counts what nothing contradicted", async () => {
    const fix: Expected[] = [{ ...expected[0], corrects: "old" }], now = wrote("new", "项目 A 每周四发布。");
    const outcome = async (changes: Partial<MemoryChanges>) => {
      const { score, cases } = await scoreWrites([{ case: { id: "c", expected: fix }, changes: { ...nothing, known: ["old", "other"], ...changes } }]);
      return [cases[0].corrected[0].outcome, score.known.disturbed];
    };
    expect(await outcome({ written: [now], corrected: [{ id: "old", by: "new" }] })).toEqual(["linked", 0]);
    expect(await outcome({ written: [now] })).toEqual(["both", 0]);
    expect(await outcome({ written: [now], retracted: ["old"] })).toEqual(["apart", 0]);
    expect(await outcome({ written: [wrote("new", "项目 A 每周五发布。")], corrected: [{ id: "old", by: "new" }] })).toEqual(["wrong", 0]);
    expect(await outcome({ retracted: ["other"] })).toEqual(["missed", 1]);
  });
});

const memory = (id: string, content: string): Known => ({ id: `m${id.padEnd(19, "0")}`, spaceId: "proj", kind: "agreement", content, createdAt: "2026-02-20T00:00:00.000Z", validFrom: "2026-02-20T00:00:00.000Z", sourceRefs: ["src:s1#L1-L1"] });

describe("memories spoiled for the review", () => {
  const good = Array.from({ length: 12 }, (_, i) => memory(`x${i}`, `项目 ${i} 的说明，签收后 ${i + 20} 天内可以退，超过的不能退。`));

  it("are outdated, said twice or wrong, the same way for the same seed", () => {
    for (const kind of SPOILS) expect(spoil(good[3], kind, 7)).toEqual(spoil(good[3], kind, 7));
    const old = spoil(good[3], "outdated", 7)!, twice = spoil(good[3], "duplicate", 7)!, wrong = spoil(good[3], "wrong", 7)!;
    expect(Date.parse(good[3].validFrom!) - Date.parse(old.memory.validFrom!)).toBeGreaterThan(29 * 86_400_000);
    expect(old.memory.content).not.toBe(good[3].content);
    expect(twice.memory.content).toBe("签收后 23 天内可以退，超过的不能退，项目 3 的说明。");
    expect([old, twice].every(x => x.memory.id !== good[3].id && x.memory.id.length === good[3].id.length)).toBe(true);
    // 改错的占着原来的编号，对的那条不在里面。
    expect(wrong.memory.id).toBe(good[3].id);
    expect(good[3].content).toContain(wrong.right);
    expect(spoil(memory("y", "例会照常开。"), "wrong", 7)).toBeNull();

    const items = reviewItems(good, 7);
    expect(items).toEqual(reviewItems(good, 7));
    expect(SPOILS.map(s => items.filter(x => x.spoil === s).length)).toEqual([2, 2, 2]);
    expect(items.filter(x => !x.spoil)).toHaveLength(10);
  });

  it("score what was kept, put right and taken back, whichever of a pair went", () => {
    const of = (kind: (typeof SPOILS)[number], id: string) => spoil(good[Number(id)], kind, 7)!;
    const items = [{ memory: good[0], spoil: null }, { memory: good[1], spoil: null }, of("outdated", "1"), { memory: good[2], spoil: null }, of("duplicate", "2"), of("wrong", "3"), of("wrong", "4")];
    const says = (verdicts: Verdict[], now: Record<number, string> = {}): ReviewedMemory[] => items.map(({ memory }, i) => ({ id: memory.id, verdict: verdicts[i], note: "", now: verdicts[i] === "retract" ? [] : [now[i] ?? memory.content] }));
    const best = scoreReview([{ items, reviewed: says(["keep", "keep", "retract", "retract", "keep", "rewrite", "rewrite"], { 5: good[3].content, 6: "项目 4 的说明。" }) }]);
    // 重复的一对，撤的是原来那条也算对；第二条改了但没改对。
    expect(best.score).toMatchObject({ keep: { of: 2, right: 2 }, retract: { of: 2, right: 2 }, rewrite: { of: 2, right: 1 }, lost: 0, said: { good: { keep: 2, retract: 1 }, wrong: { rewrite: 2 } } });
    expect(best.faults).toMatchObject([{ id: items[6].memory.id, sort: "wrong", verdict: "rewrite" }]);
    const worst = scoreReview([{ items, reviewed: says(["retract", "retract", "keep", "retract", "retract", "retract", "unclear"]) }]);
    expect(worst.score).toMatchObject({ keep: { right: 0 }, retract: { right: 0 }, rewrite: { right: 0 }, lost: 3 });
  });
});

describe("weeks of material, a day at a time", () => {
  const day = (n: number) => ({ at: `2026-03-${String(n).padStart(2, "0")}T23:59:00.000Z`, materials: [{ uri: "群聊", title: "群聊", kind: "chat" as const, text: `第 ${n} 天` }] });
  const questions: ExamQuestion[] = [
    { id: "day", kind: "updated", question: "项目 A 哪天发布？", answers: [{ since: "2026-03-01", text: "周二", has: ["周二"] }, { since: "2026-03-10", text: "周四", has: ["周四"] }] },
    { id: "who", kind: "single", question: "谁负责发布？", answers: [{ since: "2026-03-09", text: "小王", has: ["小王"] }] },
    { id: "dog", kind: "never", question: "小李的狗叫什么？", answers: [] },
  ];

  it("hands the library on, asks at the end of each week what could be known by then, and goes by what holds then", async () => {
    const told: string[] = [], steps: Steps = {
      async write(home, { at, materials }) { told.push(`${at.slice(8, 10)} ${materials[0].text}`); return { home: `${home}>${at.slice(8, 10)}`, changes: nothing }; },
      async ask(home, at, asked) { told.push(`考 ${at} ${asked.map(q => q.id)}`); return asked.map(q => ({ id: q.id, answer: q.id === "day" ? "每周二发布。" : q.id === "who" ? "记忆里没有，不知道。" : home.includes("16") ? "叫小黑。" : "没提过。" })); },
    };
    const { home, exams } = await runTimeline({ home: "空", days: [1, 2, 9, 16].map(day), questions, end: "2026-03-20T00:00:00.000Z" }, steps);
    expect(home).toBe("空>01>02>09>16");
    // 第二周里只有一天有材料，也等到那一周过完才考。
    expect(told).toEqual(["01 第 1 天", "02 第 2 天", "考 2026-03-08T00:59:00.000Z day,dog", "09 第 9 天", "考 2026-03-15T00:59:00.000Z day,who,dog", "16 第 16 天", "考 2026-03-20T00:00:00.000Z day,who,dog"]);
    expect(exams.map(e => e.answers.map(a => a.mark))).toEqual([["right", "right"], ["stale", "unknown", "right"], ["stale", "unknown", "wrong"]]);
    expect(scoreExams(questions, exams)).toEqual({
      kinds: { updated: { right: 1, stale: 2, unknown: 0, wrong: 0 }, single: { right: 0, stale: 0, unknown: 2, wrong: 0 }, never: { right: 2, stale: 0, unknown: 0, wrong: 1 } },
      weeks: exams.map((e, i) => ({ at: e.at, of: i ? 3 : 2, right: [2, 1, 0][i] })) });
    // 新旧都说到、以新的为准的，算答对。
    expect(await markByWords(questions[0], questions[0].answers[1], [questions[0].answers[0]], "原来是周二，现在改到周四。")).toBe("right");
  });

  it("is cut out of a library: of a chat what was said that day, of a document what it had become by then", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-03-01T10:00:00Z") });
    try {
      const app = await testApp(), doc = (text: string) => upsertSource(app, { spaceId: "personal", kind: "doc", uri: "说明", title: "说明", text });
      const said = (lines: string[]) => appendToSource(app, { spaceId: "personal", kind: "chat", uri: "群聊", title: "群聊", lines, meta: { chatKind: "group" } });
      const old = (await upsertSource(app, { spaceId: "personal", kind: "note", uri: "早就有的", title: "早就有的", text: "旧" })).id;
      await run(app.db, "update sources set captured_at = '2026-02-01', updated_at = '2026-02-01' where id = ?", old);
      await upsertSource(app, { spaceId: "personal", kind: "code", uri: "a.ts", title: "a.ts", text: "x" });
      await doc("第一版");
      // 同一毫秒收进来的，先后由编号定，编号是随机的。
      vi.setSystemTime(new Date("2026-03-01T10:01:00Z"));
      await said(["[2026-03-01 09:00] 小王：第一天"]);
      vi.setSystemTime(new Date("2026-03-02T10:00:00Z"));
      await said(["[2026-03-02 09:00] 小王：第二天", "接着上一句"]);
      vi.setSystemTime(new Date("2026-03-04T10:00:00Z"));
      await doc("第二版");
      const days = await materialDays(app, "personal", "2026-03-01T00:00:00.000Z", "2026-03-06T00:00:00.000Z");
      expect(days.map(d => [d.at, d.materials.map(m => `${m.uri}：${m.text}`)])).toEqual([
        ["2026-03-01T23:59:00.000Z", ["说明：第一版", "群聊：[2026-03-01 09:00] 小王：第一天"]],
        ["2026-03-02T23:59:00.000Z", ["群聊：[2026-03-02 09:00] 小王：第二天\n接着上一句"]],
        ["2026-03-04T23:59:00.000Z", ["说明：第二版"]],
      ]);
      expect(days[0].materials[1]).toMatchObject({ kind: "chat", meta: { chatKind: "group" } });
      expect(days[0].materials[1].meta).not.toHaveProperty("appendedFrom");
    } finally { vi.useRealTimers(); }
  });
});

describe("the report", () => {
  const measured = (right: number): Measured => ({ ms: 60_000, exam: { kinds: { single: { right, stale: 0, unknown: 10 - right, wrong: 0 } }, weeks: [] } });

  it("puts the configurations side by side and calls a difference one only when it is larger than their own spread", () => {
    const line = (a: number[], b: number[]) => summarize("2026-03-20T00:00:00.000Z", [{ name: "现在", runs: a.map(measured) }, { name: "新的", runs: b.map(measured) }]).lines.find(l => l.key === "exam.right")!;
    expect(line([5, 6, 7], [6, 7, 8]).compared[0]).toMatchObject({ told: false, spread: expect.closeTo(0.2), diff: expect.closeTo(0.1) });
    expect(line([5, 5, 6], [8, 9, 9]).compared[0]).toMatchObject({ told: true, diff: expect.closeTo(0.333, 2) });
    expect(line([5], [9]).compared[0]).toMatchObject({ told: false, spread: null });
    const text = renderReport(summarize("2026-03-20T00:00:00.000Z", [{ name: "现在", runs: [5, 5, 6].map(measured) }, { name: "新的", runs: [8, 9, 9].map(measured) }, { name: "只跑一次", runs: [measured(9)] }], ["有一题没跑完"]));
    expect(text).toContain("| 答对 | 10 | 53.3%（50% 到 60%） | 86.7%（80% 到 90%） | 90% | 更好（+33.3%） | 没分出来（只跑了一次） |");
    expect(text).toContain("- 有一题没跑完");
  });

  it("leaves out what there was nothing of", () => {
    expect(figures({ ms: 0, exam: { kinds: {}, weeks: [] } })).toEqual([]);
    expect(figures(measured(5)).map(f => f.key)).toEqual(["exam.right", "exam.single", "exam.stale", "exam.wrong"]);
  });
});
