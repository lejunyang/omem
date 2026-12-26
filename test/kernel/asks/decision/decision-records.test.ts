import { afterAll, describe, expect, it } from "vitest";
import { startServer } from "../../../../src/app/http/server.ts";
import { run } from "../../../../src/core/db.ts";
import { createApiToken, createUser, personalSpaceId } from "../../../../src/core/users.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { recordDecision } from "../../../../src/kernel/asks/decision-log.ts";
import { testApp } from "../../../helpers.ts";

describe("判断记录", async () => {
  const app = await testApp();
  const server = await startServer(app, { port: 0, quiet: true });
  afterAll(async () => {
    await server.close();
    app.db.close();
  });
  const path = "/api/ai/decision/records";
  const member = (await createUser(app, { id: "reader", name: "小林" })).id;
  const admin = (await createUser(app, { id: "manager", name: "小王", role: "admin" })).id;
  const ingest = async (userId: string, spaceId: string) => (await createRun(app, {
    kind: "ingest", title: "整理新材料", userId, spaceId, input: { spaces: [spaceId] },
  })).id;
  const runId = await ingest("owner", "personal"), other = await ingest(member, personalSpaceId(member));
  const at = "2026-12-20T00:00:00.000Z";
  const question = { type: "yesno" as const, instructions: "项目 A 有新决定吗？" };
  const answer = { choice: "no", probabilities: { yes: 0.1, no: 0.9 }, confidence: null, by: "示例 · 模型_1" };
  const material = { 背景: "项目 A", 新行: "周五上线" };
  const vote = { at, group: "dg-demo", tier: 2, shadow: false, adopted: true, task: "ingest-precheck", name: "facts", stop: "no", threshold: 0.7 };
  const { id } = await recordDecision(app, undefined, question, JSON.stringify(material), answer, { ref: runId }, undefined, vote);
  await run(app.db, "update decisions set label='needed',label_why='记了决定' where id=?", id);
  const shadow = await recordDecision(app, undefined, question, JSON.stringify(material), { ...answer, by: "示例 · 模型2" },
    { ref: runId }, undefined, { ...vote, shadow: true, adopted: false });
  const hidden = await recordDecision(app, undefined, question, JSON.stringify("成员的材料"), answer,
    { ref: other }, undefined, { ...vote, group: "dg-private", name: "mine", at: "2026-12-20T01:00:00.000Z" });
  const old = await recordDecision(app, "meeting", question, JSON.stringify("会议摘录"),
    { ...answer, by: answer.by + "；模型2没答上，换了一个" }, { ref: "meeting:demo" });
  await run(app.db, "update decisions set at='2026-12-19T12:00:00.000Z' where id=?", old.id);
  const list = async (query: string) => (await server.inject({ url: path + "?" + query })).json();

  it("按任务、题、模型、时间段、标注和运行筛选，在时间相同的行间稳定翻页", async () => {
    expect((await list("task=ingest-precheck")).records).toHaveLength(3);
    expect((await list("scene=facts")).records).toHaveLength(2);
    expect((await list("from=2026-12-20&to=2026-12-20T01:00:00Z")).records).toHaveLength(2);
    expect((await list("label=unlabelled")).records).toHaveLength(3);
    expect(await list("label=needed")).toMatchObject({ hasMore: false, records: [{ id }] });
    expect((await list("model=" + encodeURIComponent(answer.by))).records).toHaveLength(3);
    expect(await list("task=meeting&model=" + encodeURIComponent(answer.by))).toMatchObject({ hasMore: false, records: [
      { id: old.id, model: answer.by, task: "meeting", tier: null, runId: null, ref: "meeting:demo" },
    ] });
    const ids = [id, shadow.id].sort().reverse();
    for (const [offset, key] of ids.entries()) {
      expect(await list(`runId=${runId}&limit=1&offset=${offset}`)).toMatchObject({ hasMore: offset === 0, records: [{ id: key }] });
    }
    expect(await list(`runId=${runId}&offset=2`)).toEqual({ hasMore: false, records: [] });
    expect((await server.inject({ url: path + "?limit=0" })).statusCode).toBe(400);
  });

  it("列表返回问法和答案，详情再带上原材料", async () => {
    const { records } = await list(`runId=${runId}&label=needed`);
    expect(records).toEqual([{
      id, at, task: vote.task, scene: "facts", questionId: "facts", question: question.instructions, model: answer.by,
      tier: 2, shadow: false, adopted: true, probabilities: answer.probabilities, choice: "no", taken: "no",
      threshold: 0.7, label: "needed", labelWhy: "记了决定", runId, ref: runId, group_id: vote.group,
    }]);
    expect((await server.inject({ url: path + "/" + id })).json()).toEqual({ ...records[0], material });
    expect((await server.inject({ url: path + "/" + shadow.id })).json()).toMatchObject({ shadow: true, adopted: false, label: null });
    expect((await server.inject({ url: path + "/" + old.id })).json()).toMatchObject({ material: "会议摘录" });
    expect((await server.inject({ url: path + "/missing" })).statusCode).toBe(404);
  });

  it("成员和管理员都不能查，关掉成员个人空间可见性时本人也只能查可读运行", async () => {
    for (const user of [member, admin]) {
      const headers = { authorization: "Bearer " + await createApiToken(app, user) };
      for (const url of [path, path + "/" + hidden.id]) expect((await server.inject({ url, headers })).statusCode).toBe(403);
    }
    app.config.members.ownerSeesPersonal = false;
    try {
      expect(await list("task=ingest-precheck&limit=1")).toMatchObject({ hasMore: true, records: [{ runId }] });
      expect(await list("runId=" + other)).toEqual({ hasMore: false, records: [] });
      expect((await server.inject({ url: path + "/" + hidden.id })).statusCode).toBe(404);
      expect((await server.inject({ url: path + "/" + id })).statusCode).toBe(200);
    } finally { app.config.members.ownerSeesPersonal = true; }
  });
});
