import { seqMap } from "../../../../../src/core/seq.ts";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { App } from "../../../../../src/core/app.ts";
import { all, one } from "../../../../../src/core/db.ts";
import { createSpace } from "../../../../../src/core/spaces.ts";
import { importText } from "../../../../../src/context/sources/import.ts";
import { getMemory, memoryHistory, remember } from "../../../../../src/context/memory/store.ts";
import type { Settings } from "../../../../../src/loops/improve/worlds/host.ts";
import { readResult } from "../../../../../src/loops/improve/worlds/results.ts";
import { runSuite, type Cases } from "../../../../../src/loops/improve/worlds/memory/suite.ts";
import { emptyLibrary, runTimeline, worldSteps, type ExamQuestion } from "../../../../../src/loops/improve/worlds/memory/timeline.ts";
import { sqliteOnly, testApp } from "../../../../helpers.ts";

// Each replay starts a whole omem of its own (about ten seconds). The agent is test/kernel/agent/fake-acp/memory.ts.
vi.setConfig({ testTimeout: 280_000, hookTimeout: 60_000 });
const temp = () => mkdtempSync(join(tmpdir(), "omem-memory-"));
const config: Settings = { agents: { default: "fake", profiles: [{ id: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "memory" } }] } };

describe.skipIf(sqliteOnly("冻结库是 SQLite 文件")).concurrent("memories measured in processes of their own", () => {
  it("goes through the days from nothing: writes, corrects what changed, and is asked from its memories alone", async () => {
    const out = temp(), work = temp(), steps: string[] = [], space = { id: "proj", name: "项目 A", kind: "project" as const };
    const dir = (what: string) => join(out, steps[steps.push(`${steps.length + 1}-${what}`) - 1]);
    const chat = (text: string) => ({ uri: "群聊", title: "发布群", kind: "chat" as const, text });
    const questions: ExamQuestion[] = [
      { id: "day", kind: "updated", question: "发布日定在哪天？", answers: [{ since: "2026-03-01", text: "周二", has: ["周二"] }, { since: "2026-03-03", text: "周四", has: ["周四"] }] },
      { id: "dog", kind: "never", question: "小李的狗叫什么？", answers: [] },
    ];
    const { home, wrote, exams } = await runTimeline({ home: await emptyLibrary(join(work, "start"), space), questions, days: [
      { at: "2026-03-02T23:59:00.000Z", materials: [chat("小王：发布日定在周二，大家记一下\n小李：中午吃面吗"), { uri: "说明.md", title: "说明", kind: "doc", text: "评审定在周一上午。" }] },
      { at: "2026-03-04T23:59:00.000Z", materials: [chat("小李：好的\n小王：发布日定在周四，周二来不及")] },
    ] }, worldSteps({ dir, work, spaceId: "proj", config, timeoutMs: 120_000 }));
    expect(wrote[0].written.map(m => [m.content, m.kind, m.cites]).sort()).toEqual([
      ["发布日定在周二。", "agreement", [{ uri: "群聊", from: 1, to: 1, text: "小王：发布日定在周二，大家记一下" }]],
      ["评审定在周一上午。", "agreement", [{ uri: "说明.md", from: 1, to: 1, text: "评审定在周一上午。" }]]]);
    // 第二天接着前一天的库：群聊往后加，旧说法换成新版本。
    const [old] = wrote[0].written.filter(m => m.content.startsWith("发布日"));
    expect(wrote[1]).toMatchObject({ known: expect.arrayContaining(wrote[0].written.map(m => m.id)), written: [{ content: "发布日定在周四。", cites: [{ uri: "群聊", from: 4, to: 4 }] }], corrected: [{ id: old.id, by: wrote[1].written[0].id }], retracted: [], refused: [] });
    expect(exams).toEqual([{ at: "2026-03-05T00:59:00.000Z", answers: [{ id: "day", answer: "发布日定在周四", mark: "right" }, { id: "dog", answer: "记忆里没有，不知道。", mark: "right" }] }]);
    // 只留下最后一天之后的那份库，时间是那几天的。
    expect([steps, readdirSync(work).sort()]).toEqual([["1-write", "2-write", "3-exam"], ["after-2", "start"]]);
    const app = await App.open(home);
    expect((await memoryHistory(app, old.id)).map(m => m.createdAt.slice(0, 13))).toEqual(["2026-03-02T23", "2026-03-04T23"].map(t => expect.stringMatching(`^${t}|^${t.slice(0, 8)}0[35]T00`)));
    app.db.close();
    const calls = readFileSync(join(out, "3-exam", "products", "calls.jsonl"), "utf8").trim().split("\n").map(l => (JSON.parse(l) as { name: string }).name);
    expect(new Set(calls)).toEqual(new Set(["recall"]));
  });

  it("asks the review, one writing and the carrying of a library that stays as it was, and puts it in one report", async () => {
    const app = await testApp(), space = "proj";
    await createSpace(app, { id: space, name: "项目 A", kind: "project" });
    const rules = Array.from({ length: 6 }, (_, i) => `第 ${i + 1} 组的例会定在每月 ${i + 11} 号，不能改期。`);
    await importText(app, space, { uri: "约定.md", text: rules.join("\n") });
    const source = (await one<{ id: string }>(app.db, "select id from sources"))!.id;
    const good = await seqMap(rules, async (content, i) => ({ ...await getMemory(app, (await remember(app, { spaceId: space, kind: "agreement", content, sourceRefs: [`src:${source}#L${i + 1}-L${i + 1}`] })).id) }));
    // 库里还有一条没复核的：不是题目，不交给复核。
    await remember(app, { spaceId: "personal", kind: "fact", content: "和这次无关的一条。", sourceRefs: [`src:${source}#L1-L1`] });
    app.db.close();
    const cases: Cases = {
      recall: [{ id: "hello", text: "你好", chat: true, userId: "owner", spaceId: space, want: [] }],
      review: [{ id: "rules", good, seed: 3 }],
      write: [{ id: "moved", at: "2026-03-02T01:00:00.000Z", spaceId: space, materials: [{ uri: "通知.md", title: "通知", kind: "note", text: "发布日定在周四。" }],
        memories: [{ id: "m0moved000000000001", spaceId: space, kind: "agreement", content: "发布日定在周二。" }, { id: "m0other000000000001", spaceId: space, kind: "agreement", content: "例会在三楼开。" }],
        expected: [{ id: "day", want: "must", text: "发布日定在周四", has: ["周四"], spaceId: space, lines: [{ uri: "通知.md", from: 1, to: 1 }], corrects: "m0moved000000000001" }] }],
    };
    const evals = temp(), { id, dir, report } = await runSuite({ home: app.home, at: "2026-03-02T00:00:00.000Z", evals, world: null, setups: [{ name: "假的", config }], cases, runs: 1, parallel: 3, timeoutMs: 120_000 });
    const value = Object.fromEntries(report.lines.map(l => [l.key, l.setups[0]!.mean]));
    expect(value).toMatchObject({ "write.must": 1, "write.right": 1, "write.lines": 1, "write.space": 1, "correct.linked": 1, "correct.disturbed": 0, "review.keep": 1, "review.rewrite": 1, "review.retract": 1, "review.lost": 0, "recall.idle": 0 });
    expect(report.notes).toEqual(["“假的”有 7 条有效的记忆没有向量，“按消息带上”找不到它们，分数偏低。"]);
    expect(readFileSync(join(dir, "report.md"), "utf8")).toContain("| 该改的改对了 | 1 | 100% |");
    const kept = readResult(evals, id), review = kept.replays.find(r => r.what === "复核 rules")!;
    expect([kept.error, kept.lines.find(l => l.key === "review.rewrite")!.setups, kept.replays.map(r => r.status)]).toEqual([null, [{ mean: 1, low: 1, high: 1, runs: 1 }], ["done", "done", "done"]]);
    expect(existsSync(join(dir, review.dir, "products", "prompts"))).toBe(true);
    const after = await App.open(app.home);
    expect(await all(after.db, "select count(*) n, sum(reviewed_at is null) waiting from memories where status = 'active'")).toEqual([{ n: 7, waiting: 7 }]);
    after.db.close();
  });
});
