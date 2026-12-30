import { cleanupApps, win, at, pastAsk, oldSource } from "./eval-fixture.ts";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { getRun, listRuns, waitForRun } from "../../../src/kernel/agent/run/runs.ts";
import { one, run } from "../../../src/core/db.ts";
import { caseDir, collectCase, getCase, updateCase } from "../../../src/loops/improve/evals/cases.ts";
import { evalRetrieval } from "../../../src/loops/improve/evals/retrieval.ts";
import { compareConfigs, getEval } from "../../../src/loops/improve/evals/run.ts";
import { readTape, recordTool } from "../../../src/loops/improve/evals/tape.ts";
import { previewCase } from "../../../src/loops/improve/evals/turns.ts";
import { deleteSource, upsertSource } from "../../../src/context/sources/store.ts";
import { readyHome } from "../../helpers.ts";

export function registerEvalReplay() {
  /**
   * End to end over ACP (test/fake-acp-agent.ts, FAKE_MODE=eval): ask, collect, run two and three
   * configurations side by side, read the comparison. The original answer really searches, reads a
   * source, calls an outside tool and runs a guarded command; the re-runs read the library and get
   * the rest from the recording.
   */
  describe.skipIf(win)("end to end: collect a question, re-run it under several configurations, compare", async () => {
    const home = mkdtempSync(join(tmpdir(), "omem-evals-"));
    const realDir = mkdtempSync(join(tmpdir(), "omem-acme-"));
    const counter = join(realDir, "ran.log");
    writeFileSync(join(realDir, "acmectl"), `#!/bin/sh\necho "$@" >> "${counter}"\necho "值班：小王"\n`);
    chmodSync(join(realDir, "acmectl"), 0o755);
    const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
    const oldPath = process.env[pathKey];
    process.env[pathKey] = [realDir, oldPath].join(delimiter);
    afterAll(() => { process.env[pathKey] = oldPath; });
    const agent = { transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")] };
    const planFile = join(home, "plan.json");
    const plan = (commands: string[][], sourceId = "") => JSON.stringify({ ...(sourceId ? { read: sourceId, cite: `src:${sourceId}#L1-L1` } : {}), calls: [{ tool: "list_rules" }], commands });
    writeFileSync(
      join(home, "config.json"),
      JSON.stringify({
        security: { commandRules: [{ command: "acmectl", args: "^deploy", action: "approve" }] },
        agents: {
          default: "fake",
          roles: { "eval-judge": "fake-judge" },
          profiles: [
            { id: "fake", ...agent, env: { FAKE_MODE: "eval", FAKE_EVAL_PLAN_FILE: planFile, FAKE_PROMPT_LOG: join(home, "eval-prompts.jsonl") } },
            { id: "fake-other", ...agent, env: { FAKE_MODE: "eval", FAKE_EVAL_PLAN: plan([["oncall", "--team", "b"]]), FAKE_PROMPT_LOG: join(home, "other-prompts.jsonl") } },
            { id: "fake-judge", ...agent, env: { FAKE_MODE: "eval", FAKE_PROMPT_LOG: join(home, "judge-prompts.jsonl") } },
          ],
        },
      }),
    );
    const { boot } = await import("../../../src/main.ts");
    const { ask } = await import("../../../src/kernel/agent/jobs.ts");
    const { app, server } = await boot(await readyHome(home), { port: 0, quiet: true, background: false });
    cleanupApps.push(app);
    afterAll(async () => { await server.close(); });
    const api = async <T>(method: string, path: string, body?: unknown) => {
      const res = await fetch(`${app.baseUrl}${path}`, { method, headers: body === undefined ? {} : { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      const out = (await res.json()) as T & { error?: string };
      if (!res.ok) throw new Error(`${res.status} ${out.error}`);
      return out;
    };
    const ran = () => (existsSync(counter) ? readFileSync(counter, "utf8").trim().split("\n").length : 0);
    type Shown = { status: string; summary: { drifted: number; configs: { key: string; mean: number | null; scored: number; misses: number }[]; pairs: { a: string; b: string; aWins: number; bWins: number; ties: number }[] }; rows: { caseId: string; results: Record<string, { status: string; health: string; score: number | null; answer: string; misses: { name: string }[]; frozenUsed: string[]; runId: string; points: { id: number; verdict: string; text: string }[] }>; pairs: { a: string; b: string; verdict: string; agree: boolean }[] }[] };
    let sourceId = "";
    let caseId = "";
    let askRun = "";

    it("records the original answer's calls and collects it from the run", async () => {
      sourceId = await oldSource(app, "plan.md", "同步约定", "每周四下午三点和小王同步项目 A 进度。");
      writeFileSync(planFile, plan([["oncall", "--team", "a"]], sourceId));
      const { runId } = await ask(app, { userId: "owner", text: "和小王什么时候同步" });
      askRun = runId!;
      const original = await waitForRun(app, askRun);
      expect(original.status).toBe("done");
      expect(String(original.output.answer)).toContain("acmectl oncall --team a=0:值班：小王");
      expect(ran()).toBe(1);
      const tape = readTape(app, askRun)!;
      expect(tape.map((e) => `${e.t}:${e.name}`)).toEqual(["tool:search", "tool:read_source", "tool:list_rules", "command:acmectl"]);
      expect(tape[3]).toMatchObject({ args: ["oncall", "--team", "a"], text: "值班：小王\n", code: 0 });
      // Make the question older than the evaluation's own material.
      await run(app.db, "update runs set created_at = ?, started_at = ? where id = ?", at(-30), at(-30), askRun);
      await run(app.db, "update messages set created_at = ? where run_id = ? or id in (select value from json_each(json_extract((select input from runs where id = ?), '$.messageIds')))", at(-30), askRun, askRun);

      const c = await api<{ id: string; complete: boolean; materials: { tape: string; calls: Record<string, number>; gold: { sources: { id: string }[] } } }>("POST", "/api/evals/cases", { runId: askRun, rubric: ["说出每周四下午三点", "说明用了什么做法"] });
      caseId = c.id;
      expect(c).toMatchObject({ complete: true, materials: { tape: "recorded", calls: { live: 2, outside: 1, commands: 1, lost: 0 }, gold: { sources: [{ id: sourceId }] } } });
      const listed = await api<{ cases: { id: string; baseRunId: string }[] }>("GET", `/api/evals/cases?run=${askRun}`);
      expect(listed.cases.map((x) => x.id)).toEqual([caseId]);
      const shown = await api<{ health: { health: string }; calls: { name: string; how: string }[] }>("GET", `/api/evals/cases/${caseId}`);
      expect(shown.health.health).toBe("stable");
      expect(shown.calls.map((x) => [x.name, x.how])).toEqual([["search", "live"], ["read_source", "live"], ["list_rules", "replay"], ["acmectl", "replay"]]);
      expect(await api<{ title: string; text: string }>("GET", `/api/evals/cases/${caseId}/frozen?kind=source&ref=${sourceId}`)).toMatchObject({ title: "同步约定", text: "每周四下午三点和小王同步项目 A 进度。" });
      expect((await api<{ text: string; note: string }>("GET", `/api/evals/cases/${caseId}/frozen?kind=call&ref=3`))).toMatchObject({ text: expect.stringContaining("$ acmectl oncall --team a\n\n值班：小王"), note: "退出码 0" });
    }, 60000);

    it("measures retrieval on the case's evidence without an agent", async () => {
      const r = await evalRetrieval(app, { userId: "owner", set: "default" });
      expect(r).toMatchObject({ cases: 1, withoutEvidence: 0, recall10: 1, recall50: 1, mrr10: 1, ndcg10: 1 });
      expect(r.rows[0]).toMatchObject({ caseId, gold: 1, found10: 1, firstAt: 1, missed: [] });
      expect((await api<{ cases: number; recall10: number }>("POST", "/api/evals/retrieval", { set: "default", rerank: false })).recall10).toBe(1);
    });

    it("runs the configurations side by side: outside calls come from the recording, points are scored, answers compared in both orders", async () => {
      const memories = (await one<{ n: number }>(app.db, "select count(*) n from memories"))!.n;
      const started = await api<{ id: string; runId: string; cases: number; configs: { key: string; label: string }[] }>("POST", "/api/evals/runs", {
        set: "default",
        configs: [{ label: "现在的设置" }, { label: "新做法", note: "用新做法回答" }, { label: "换一种查法", ai: { profile: "fake-other" } }],
      });
      expect(started.configs.map((c) => c.key)).toEqual(["A", "B", "C"]);
      const done = await waitForRun(app, started.runId);
      expect(done.error).toBeNull();
      expect(done.status).toBe("done");
      const e = await api<Shown>("GET", `/api/evals/runs/${started.id}`);
      expect(e.status).toBe("done");
      const row = e.rows[0];
      expect(Object.keys(row.results).sort()).toEqual(["A", "B", "C"]);
      for (const k of ["A", "B", "C"]) expect(row.results[k], k).toMatchObject({ status: "done", health: "stable", frozenUsed: [] });
      // The recorded command and tool were given back; the real program did not run again.
      expect(row.results.A.answer).toContain("acmectl oncall --team a=0:值班：小王");
      expect(row.results.A.answer).toContain("read=材料");
      expect(row.results.A.misses).toEqual([]);
      expect(row.results.B.misses).toEqual([]);
      expect(row.results.C.answer).toMatch(/acmectl oncall --team b=1:.*当时没有这份数据/);
      expect(row.results.C.misses.map((m) => m.name)).toEqual(["acmectl"]);
      expect(ran()).toBe(1);
      // Rubric: “新做法” meets both points; without it the first is partial and the second missed.
      expect(row.results.B).toMatchObject({ score: 1, points: [{ id: 1, verdict: "met", text: "说出每周四下午三点" }, { id: 2, verdict: "met" }] });
      expect(row.results.A).toMatchObject({ score: 0.25, points: [{ id: 1, verdict: "partial" }, { id: 2, verdict: "missed" }] });
      expect(row.pairs.map((p) => [p.a, p.b, p.verdict, p.agree])).toEqual([["A", "B", "b", true], ["A", "C", "tie", true], ["B", "C", "a", true]]);
      expect(e.summary.configs.map((c) => [c.key, c.mean, c.scored, c.misses])).toEqual([["A", 0.25, 1, 0], ["B", 1, 1, 0], ["C", 0.25, 1, 1]]);
      expect(e.summary.pairs.find((p) => p.a === "A" && p.b === "B")).toMatchObject({ aWins: 0, bWins: 1, ties: 0 });

      // The arms and the judge's calls are children of the evaluation; nothing was written.
      const children = await listRuns(app, { parentId: started.runId });
      expect(children.filter((r) => r.kind === "eval-arm")).toHaveLength(3);
      expect(children.filter((r) => r.kind === "eval-judge")).toHaveLength(3 + 3 * 2);
      expect((await one<{ n: number }>(app.db, "select count(*) n from memories"))!.n).toBe(memories);
      expect(readTape(app, row.results.A.runId)).toBeNull();
      expect((await getRun(app, row.results.A.runId)).output.misses).toBe(0);

      const cmp = await api<{ tally: Record<string, number>; rows: { better: string; by: string; points: { id: number; a: string; b: string }[] }[] }>("GET", `/api/evals/runs/${started.id}/compare?a=A&b=B`);
      expect(cmp.tally).toEqual({ a: 0, b: 1, tie: 0, none: 0 });
      expect(cmp.rows[0]).toMatchObject({ better: "b", by: "pair", points: [{ id: 1, a: "partial", b: "met" }, { id: 2, a: "missed", b: "met" }] });
      // Read the other way round, the same case goes to the other side.
      expect((await compareConfigs(app, started.id, "B", "A", "owner")).tally).toEqual({ a: 1, b: 0, tie: 0, none: 0 });
      await expect(api("GET", `/api/evals/runs/${started.id}/compare?a=A&b=A`)).rejects.toThrow(/400/);
    }, 180000);

    it("a configuration can carry another version of the assistant's instructions, give a skill with the task and leave one out", async () => {
      const { saveSkill } = await import("../../../src/kernel/agent/prompt/specs.ts");
      const { roleSourceText } = await import("../../../src/kernel/agent/prompt/builtin-roles.ts");
      await saveSkill(app, { name: "checklist", description: "回答前先核对原文", body: "先核对原文再回答。", status: "active" });
      await saveSkill(app, { name: "old-way", description: "旧的同步约定查法", body: "直接凭印象回答。", status: "active" });
      const { resolveConfigs } = await import("../../../src/loops/improve/evals/run.ts");
      const [resolved] = await resolveConfigs(app, [{ label: "", skills: [{ name: "checklist", mode: "add" }, { name: "old-way", mode: "off" }], role: { source: true } }], "owner");
      expect(resolved).toMatchObject({ key: "A", label: "源码版说明，+checklist，-old-way", ai: { profile: "fake" }, skills: [{ name: "checklist", mode: "add", text: "先核对原文再回答。" }, { name: "old-way", mode: "off" }] });
      expect(resolved.role!.text).toBe(roleSourceText("assistant"));
      await expect(() => resolveConfigs(app, [{ label: "", ai: { profile: "nobody" } }], "owner")).rejects.toThrow(/没有这个后端/);
      await expect(() => resolveConfigs(app, Array.from({ length: 5 }, () => ({ label: "" })), "owner")).rejects.toThrow(/最多 4 个配置/);

      const started = await api<{ id: string; runId: string }>("POST", "/api/evals/runs", {
        caseIds: [caseId],
        configs: [
          { label: "另一版说明", ai: { profile: "fake-other" }, role: { text: `${roleSourceText("assistant")}\n\n## 评测专用说明\n\n回答前先说明依据。` }, skills: [{ name: "checklist", mode: "add" }, { name: "old-way", mode: "off" }] },
          { label: "同一个后端，现在的说明", ai: { profile: "fake-other" } },
        ],
      });
      expect((await waitForRun(app, started.runId)).status).toBe("done");
      const prompts = readFileSync(join(home, "other-prompts.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as string);
      const [last, plain] = [prompts.slice(-2).find((x) => x.includes("## 评测专用说明"))!, prompts.slice(-2).find((x) => !x.includes("## 评测专用说明"))!];
      expect(last).toContain("回答前先说明依据。");
      expect(last).toContain("这次多给你一份做法（技能「checklist」）。适用就照着做，不适用就忽略：\n\n先核对原文再回答。");
      expect(last).toContain("这次重答优先用外部查询的录像");
      expect(last).toContain("“实时查询”可能查到提问之后的数据");
      expect(last).not.toContain("旧的同步约定查法");
      // The other arm, on the same backend at the same time, ran on the assistant's own instructions with the skill in its list.
      expect(plain).toContain("旧的同步约定查法");
      expect(plain).not.toContain("这次多给你一份做法");
      // What the evaluation stored names the version, not the text.
      const shown = await api<{ configDetails: { role?: { custom?: boolean; text?: string }; skills?: { name: string; text?: string }[] }[] }>("GET", `/api/evals/runs/${started.id}`);
      expect(shown.configDetails[0]).toMatchObject({ role: { custom: true }, skills: [{ name: "checklist", mode: "add" }, { name: "old-way", mode: "off" }] });
      expect(JSON.stringify(shown.configDetails)).not.toContain("评测专用说明");
    }, 120000);

    it("after the cited source is rewritten, the next evaluation reads the frozen copy and says so on the result", async () => {
      await upsertSource(app, { spaceId: "personal", kind: "doc", uri: "plan.md", title: "同步约定", text: "改成每周二上午十点同步。" });
      const started = await api<{ id: string; runId: string }>("POST", "/api/evals/runs", { caseIds: [caseId], configs: [{ label: "现在的设置" }] });
      expect((await waitForRun(app, started.runId)).status).toBe("done");
      const e = await api<Shown>("GET", `/api/evals/runs/${started.id}`);
      const r = e.rows[0].results.A;
      expect(r).toMatchObject({ status: "done", health: "frozen", frozenUsed: [`src:${sourceId}`] });
      expect(r.answer).toContain("每周四下午三点和小王同步项目 A 进度。");
      expect(r.answer).not.toContain("每周二");
      expect(e.rows[0].pairs).toEqual([]);
    }, 120000);

    it("a case whose evidence is gone with no copy is not run or scored this time", async () => {
      rmSync(join(caseDir(app, caseId), "sources", `${sourceId}.json`));
      await deleteSource(app, sourceId);
      const before = ran();
      const started = await api<{ id: string; runId: string }>("POST", "/api/evals/runs", { caseIds: [caseId], configs: [{ label: "现在的设置" }, { label: "新做法", note: "用新做法回答" }] });
      expect((await waitForRun(app, started.runId)).status).toBe("done");
      const e = await api<Shown>("GET", `/api/evals/runs/${started.id}`);
      expect(Object.values(e.rows[0].results).map((r) => [r.status, r.health, r.score])).toEqual([["skipped", "drifted", null], ["skipped", "drifted", null]]);
      expect(e.summary.drifted).toBe(1);
      expect(e.summary.configs.every((c) => c.scored === 0 && c.mean === null)).toBe(true);
      expect(await listRuns(app, { parentId: started.runId })).toHaveLength(0);
      expect((await getCase(app, caseId, "owner")).driftStreak).toBe(1);
      expect(ran()).toBe(before);
    }, 60000);

    it("replays a session with each configuration's own answers, then stops when the judge confirms the conclusion", async () => {
      const first = await pastAsk(app, "出库了吗？", "原答一：未查到记录", { minutesAgo: 70, meta: { asker: "小林" } });
      const second = await pastAsk(app, "请按上午十点查。", "原答二：暂时无法确定", { conv: first.conv, minutesAgo: 55 });
      const third = await pastAsk(app, "再看这条凭据。", "原答三：已确认出库", { conv: first.conv, minutesAgo: 40 });
      const ids = [first.runId, second.runId, third.runId];
      const preview = await api<Awaited<ReturnType<typeof previewCase>>>("GET", `/api/evals/cases/preview?runId=${second.runId}`);
      expect(preview).toMatchObject({ kind: "session", runId: second.runId });
      expect(preview.turns.map((t) => t.runId)).toEqual(ids);
      const before = await api<{ cases: unknown[] }>("GET", `/api/evals/cases?run=${first.runId}`);
      expect(before.cases).toEqual([]);
      recordTool(app, second.runId, "list_rules", {}, { text: "录于第二轮", isError: false }, 10, false);
      recordTool(app, third.runId, "list_rules", {}, { text: "录于第三轮", isError: false }, 10, false);
      writeFileSync(planFile, JSON.stringify({ calls: [{ tool: "list_rules" }] }));
      const c = await api<Awaited<ReturnType<typeof collectCase>>>("POST", "/api/evals/cases", { runId: second.runId });
      expect(c.original.resolvedAt).toBeUndefined();
      const listed = await api<{ cases: { id: string; turnCount: number }[] }>("GET", `/api/evals/cases?run=${third.runId}`);
      expect(listed.cases.map((x) => [x.id, x.turnCount])).toEqual([[c.id, 3]]);
      const conflict = await fetch(`${app.baseUrl}/api/evals/cases`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ runId: first.runId }) });
      expect(conflict.status).toBe(409);
      expect(await conflict.json()).toMatchObject({ caseId: c.id });

      const runEval = async (configs: { label: string; note?: string }[]) => {
        const started = await api<{ id: string; runId: string }>("POST", "/api/evals/runs", { caseIds: [c.id], configs });
        expect((await waitForRun(app, started.runId)).status).toBe("done");
        return { ...started, evaluation: await getEval(app, started.id, "owner"), children: await listRuns(app, { parentId: started.runId }) };
      };
      const full = await runEval([{ label: "无参考" }]);
      expect(full.evaluation.rows[0].results.A).toMatchObject({ status: "done", turns: 3, resolvedAt: null, resolutionChecked: false });
      expect(full.children.filter((r) => r.kind === "eval-arm")).toHaveLength(3);
      expect(full.children.filter((r) => r.input.mode === "resolution")).toHaveLength(0);
      const checked = await api<Awaited<ReturnType<typeof updateCase>>>("PATCH", `/api/evals/cases/${c.id}`, { reference: "已确认出库" });
      expect(checked.original.resolvedAt).toBe(3);
      expect((await listRuns(app, { kind: "eval-judge" })).filter((r) => r.input.caseId === c.id && r.input.mode === "original-resolution")).toHaveLength(1);
      expect((await api<{ case: typeof c }>("GET", `/api/evals/cases/${c.id}`)).case).toMatchObject({ original: { resolvedAt: 3 }, turns: ids.map((runId) => ({ runId })) });
      writeFileSync(join(home, "eval-prompts.jsonl"), "");
      const rated = await runEval([{ label: "两轮", note: "在第 2 轮得出结论" }, { label: "一轮", note: "在第 1 轮得出结论" }, { label: "还没查到" }]);
      const row = rated.evaluation.rows[0];
      expect(row.results.A).toMatchObject({ status: "done", turns: 2, resolvedAt: 2, resolutionChecked: true, answer: expect.stringContaining("录于第三轮") });
      expect(row.results.B).toMatchObject({ status: "done", turns: 1, resolvedAt: 1, resolutionChecked: true, answer: expect.stringContaining("录于第二轮") });
      expect(row.results.C).toMatchObject({ status: "done", turns: 3, resolvedAt: null, resolutionChecked: true });
      expect(row.pairs.find((p) => p.a === "A" && p.b === "B")).toMatchObject({ verdict: "b", agree: true });
      expect(rated.evaluation.summary?.configs.map((x) => [x.meanResolvedAt, x.resolutionRate, x.resolutionCases])).toEqual([[2, 1, 1], [1, 1, 1], [null, 0, 1]]);
      expect(await compareConfigs(app, rated.id, "A", "B", "owner")).toMatchObject({ a: { meanResolvedAt: 2, resolutionRate: 1 }, b: { meanResolvedAt: 1, resolutionRate: 1 }, rows: [{ a: { turns: 2, resolvedAt: 2 }, b: { turns: 1, resolvedAt: 1 } }] });
      expect(rated.children.filter((r) => r.kind === "eval-arm").map((r) => [r.input.turn, r.input.asOf, r.input.baseRunId])).toEqual(expect.arrayContaining([[1, first.asOf, first.runId], [2, second.asOf, second.runId], [3, third.asOf, third.runId]]));
      expect(rated.children.filter((r) => r.kind === "eval-arm")).toHaveLength(6);
      expect(rated.children.filter((r) => r.input.mode === "resolution")).toHaveLength(6);
      const prompts = readFileSync(join(home, "eval-prompts.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as string);
      const secondA = prompts.find((p) => p.includes("这是第 2 轮。") && p.includes("在第 2 轮得出结论"))!;
      expect(secondA).toContain("# 到目前为止的对话");
      expect(secondA).toContain("小林：出库了吗？");
      expect(secondA).toContain("list_rules=录于第二轮");
      expect(secondA).toContain("请按上午十点查。");
      expect(secondA).not.toContain("原答一");
      expect(secondA).not.toContain("再看这条凭据。");
    }, 180000);

    it("judges the original sequence at collection when a reference is supplied, then clears a removed reference", async () => {
      const first = await pastAsk(app, "发货了吗", "已确认出库", { minutesAgo: 60 });
      const second = await pastAsk(app, "几点？", "十点。", { conv: first.conv, minutesAgo: 30 });
      const c = await api<Awaited<ReturnType<typeof collectCase>>>("POST", "/api/evals/cases", { runId: second.runId, reference: "已确认出库" });
      expect(c.original.resolvedAt).toBe(1);
      const edited = await updateCase(app, c.id, { reference: "" }, "owner");
      expect(edited.original.resolvedAt).toBeUndefined();
    }, 30000);

    it("keeps instance evaluations private and separates the personal case permission", async () => {
      const roles = app.config.agents.roles;
      app.config.agents.roles = {};
      await expect(api("POST", "/api/evals/runs", { caseIds: [caseId], configs: [{ label: "" }] })).rejects.toThrow(/先给评判选模型/);
      app.config.agents.roles = roles;
      const { ROUTE_RULES } = await import("../../../src/kernel/identity/routes.ts");
      for (const [route, rule] of Object.entries(ROUTE_RULES)) if (route.includes("/api/evals")) {
        if (/\/api\/evals\/(?:cases|expectations|cohorts|knowledge)(?:\/|$)/.test(route)) expect(rule, route).toMatchObject({ cap: "improve.cases.edit" });
        else expect(rule, route).toBe("owner");
      }
      expect(Object.keys(ROUTE_RULES).filter((r) => r.includes("/api/evals")).length).toBe(27);
    });
  });
}
