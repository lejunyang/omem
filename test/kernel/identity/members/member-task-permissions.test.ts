import { afterAll, describe, expect, it, vi } from "vitest";
import { boot } from "../../../../src/main.ts";
import { one, run } from "../../../../src/core/db.ts";
import { callTool, contextToolNames, type ToolContext } from "../../../../src/agents/tools.ts";
import { upsertItem } from "../../../../src/context/items/store.ts";
import * as runner from "../../../../src/kernel/agent/run/runner.ts";
import * as accounts from "../../../../src/kernel/agent/accounts/member-run-ai.ts";
import { setAssist } from "../../../../src/kernel/identity/member-assist.ts";
import { addMessage, createThread } from "../../../../src/kernel/agent/session/threads.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser, linkIdentity } from "../../../../src/core/users.ts";
import { __testHandlers, createRun, getRun, stopWorker } from "../../../../src/kernel/agent/run/runs.ts";
import { saveRole } from "../../../../src/kernel/identity/permissions.ts";
import { setVisibility } from "../../../../src/kernel/identity/visibility.ts";
import { registerScheduleKind, stopScheduler, upsertSchedule } from "../../../../src/kernel/runs/scheduler.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { saveRule } from "../../../../src/loops/rules/store.ts";
import { testApp } from "../../../helpers.ts";

describe("成员从材料页整理，以及从设置运行已授权的定时任务", async () => {
  const fixture = await testApp(), home = fixture.home;
  fixture.db.close();
  const { app, server } = await boot(home, { port: 0, quiet: true, background: false });
  stopWorker();
  afterAll(async () => { stopScheduler(app); await server.close(); stopWorker(); app.db.close(); });

  const team = "project-a", hidden = "project-b";
  for (const space of [team, hidden]) await createSpace(app, { id: space, name: space });
  const headers = async (user: string) => ({ authorization: `Bearer ${await createApiToken(app, user, "test")}` });

  it("只授予空间整理时，成员能预估和管理自己的批次，看不到别人的任务或限制材料", async () => {
    const role = await saveRole(app, { id: "digest-reader", name: "精读整理", scope: "space", permissions: ["space.read", "memory.write", "sources.digest"] });
    for (const user of ["first", "second"]) {
      await createUser(app, { id: user, name: user });
      await addMember(app, team, user, role.id);
      await addMember(app, hidden, user, "editor");
    }
    const hdr = await headers("first"), other = await headers("second");
    const payload = { space: team, mode: "digest", userId: "second", goal: "提取可复用的约定" };
    const options = await server.inject({ method: "GET", url: `/api/digest-jobs/options?space=${team}`, headers: hdr });
    expect(options.json()).toEqual({ canDigest: true, canTriage: false });
    for (const uri of ["公开", "受限"]) {
      const doc = await upsertSource(app, { spaceId: team, kind: "doc", uri, title: uri, text: uri });
      if (uri === "受限") await setVisibility(app, doc.id, "restricted");
    }
    const nJobs = async () => (await one<{ n: number }>(app.db, "select count(*) n from digest_jobs"))!.n;
    const before = await nJobs();
    const preview = await server.inject({ method: "POST", url: "/api/digest-jobs/preview", payload, headers: hdr });
    expect(preview.json()).toEqual({ matched: 1 });
    expect(await nJobs()).toBe(before);
    expect((await server.inject({ method: "POST", url: "/api/digest-jobs/preview", headers: hdr,
      payload: { ...payload, mode: "unknown" } })).statusCode).toBe(400);
    expect((await server.inject({ method: "POST", url: "/api/digest-jobs", headers: hdr,
      payload: { ...payload, execution: { profile: "not-installed", source: "user" } } })).statusCode).toBe(400);
    expect(await nJobs()).toBe(before);
    const create = await server.inject({ method: "POST", url: "/api/digest-jobs", payload, headers: hdr });
    expect(create.statusCode).toBe(200);
    const job = create.json();
    expect(job).toMatchObject({ total: 1, status: "active", body: { userId: "first" } });
    expect((await server.inject({ method: "GET", url: "/api/digest-jobs", headers: other })).json()).toEqual([]);
    expect((await server.inject({ method: "POST", url: `/api/digest-jobs/${job.id}/pause`, headers: other })).statusCode).toBe(404);
    expect((await server.inject({ method: "POST", url: `/api/digest-jobs/${job.id}/pause`, headers: hdr })).json()).toMatchObject({ status: "paused" });
    expect((await server.inject({ method: "PUT", url: `/api/digest-jobs/${job.id}`, headers: hdr, payload: { batch: 9 } })).json().body.batch).toBe(9);
    // The owner sees a member's job and may stop it, but never resumes or re-paces it on the member's account.
    const owner = await headers("owner");
    const listed = (await server.inject({ method: "GET", url: "/api/digest-jobs?all=1", headers: owner })).json() as { id: string; mine: boolean }[];
    expect(listed.find(j => j.id === job.id)).toMatchObject({ mine: false });
    expect((await server.inject({ method: "POST", url: `/api/digest-jobs/${job.id}/resume`, headers: owner })).statusCode).toBe(404);
    expect((await server.inject({ method: "PUT", url: `/api/digest-jobs/${job.id}`, headers: owner, payload: { batch: 3 } })).statusCode).toBe(404);
    expect((await server.inject({ method: "POST", url: `/api/digest-jobs/${job.id}/stop`, headers: owner })).json()).toMatchObject({ status: "stopped" });
    for (const url of ["/api/digest-jobs/preview", "/api/digest-jobs"]) {
      for (const bad of [{ ...payload, mode: "triage" }, { ...payload, space: hidden }])
        expect((await server.inject({ method: "POST", url, payload: bad, headers: hdr })).statusCode).toBe(403);
    }
  });

  it("已授权的成员可以按次整理自己的工作线、抽检材料和复核回答，不动全库任务", async () => {
    const userId = "case-worker", spaceId = "personal-case-worker";
    const role = await saveRole(app, { id: "case-role", name: "手动整理", scope: "global", permissions: ["settings.assistant.view", "schedules.run"] });
    await createUser(app, { id: userId, name: "小林", role: role.id });
    const me = await headers(userId);
    const start = (id: string) => server.inject({ method: "POST", url: `/api/schedules/${id}/run`, headers: me, payload: { mine: true } });
    const handle = async (id: string) => {
      await run(app.db, "update runs set status='running' where id=?", id);
      const job = await getRun(app, id);
      return __testHandlers.get(job.kind)!({ app, run: job, signal: new AbortController().signal, event() {}, output() {} });
    };
    expect((await start("work-state")).statusCode).toBe(403);
    const account = vi.spyOn(accounts, "routineUseProblem").mockResolvedValue(null);
    const routine = (on: boolean, perDay = 3) => setAssist(app, { people: { [userId]: { routine: on, perDay, uses: ["shared"] } } });
    await routine(true);
    const local = await upsertItem(app, undefined, { userId, spaceId, title: "计划演练" }, "user");
    await upsertItem(app, undefined, { userId: "owner", spaceId: "personal", title: "外部事项" }, "user");
    const doc = await upsertSource(app, { spaceId, uri: "doc:exercise", kind: "doc", title: "演练清单", text: "交接时核对场次。" });
    await run(app.db, "update sources set attention='reference', attention_by='agent', attention_at=? where id=?", new Date().toISOString(), doc.id);
    const thread = await createThread(app, { userId, spaceId, channel: "web" });
    const answer = async (who: string, question: string, conversation = thread) => {
      const r = await createRun(app, { kind: "ask", userId, spaceId, lane: conversation.id, input: { conversationId: conversation.id }, title: "询问演练" });
      await addMessage(app, conversation.id, "user", question, r.id, { userId });
      await addMessage(app, conversation.id, "assistant", "周四举行。", r.id);
      await run(app.db, "update runs set status='done', identity_id=? where id=?", who, r.id);
      return r.id;
    };
    const ownAnswer = await answer(userId, "演练什么时候开始？"), other = await answer("owner", "借用别人的账号");
    const model = vi.spyOn(runner, "runRole").mockImplementation(async (_app, input) => {
      const ctx: ToolContext = { app, userId, spaceId, runId: input.runId, actor: "agent", role: input.role, tools: null, spaces: [spaceId] };
      expect(input).toMatchObject({ userId, spaces: [spaceId], readScope: [spaceId], noExtraMcp: true, fullAccess: false });
      expect(input.task).not.toMatch(/借用别人的账号|外部事项/);
      const tool = input.requiredTools![0];
      const task = (id: string) => ({ tasks: [{ title: "查询演练", answers: [{ run_id: id, label: "next", why: "已确认时间" }], type: "查询", outcome: "done" }] });
      if (tool === "review_reply_outcomes") {
        expect(input.task).toContain("演练什么时候开始");
        expect((await callTool(ctx, tool, task(other))).isError).toBe(true);
        const newer = await answer(userId, "新话题", await createThread(app, { userId, spaceId, channel: "web" }));
        expect((await callTool(ctx, tool, task(newer))).isError).toBe(true);
      }
      const data = tool === "review_reply_outcomes" ? task(ownAnswer) : tool === "submit_level_check" ? { verdict: "ok", reason: "内容与级别相符" }
        : { lines: [{ name: "项目 A 演练", why: "场次还未全部确定", items: [local.id] }] };
      const r = await callTool(ctx, tool, data);
      expect(r.isError, r.text).toBe(false);
      return { text: "完成", profileId: "fake" } as Awaited<ReturnType<typeof runner.runRole>>;
    });
    try {
      const listed = (await server.inject({ method: "GET", url: "/api/schedules", headers: me })).json();
      expect(listed.schedules.filter((s: { personal?: string }) => s.personal).map((s: { id: string }) => s.id).sort())
        .toEqual(["outcome-review", "quality-audit", "work-state"]);
      expect((await start("heartbeat")).statusCode).toBe(403);
      for (const kind of ["work-state", "quality-audit", "outcome-review"]) {
        const response = await start(kind);
        expect(response.statusCode, response.body).toBe(200);
        const { runId } = response.json();
        expect((await getRun(app, runId)).input).toMatchObject({ personalTask: userId, spaces: [spaceId], routine: true, accountUses: ["shared"] });
        expect((await start(kind)).statusCode).toBe(409);
        if (kind === "work-state") {
          await routine(false);
          await expect(handle(runId)).rejects.toMatchObject({ status: 403 });
          await routine(true);
          await run(app.db, "update runs set beneficiary_id='owner' where id=?", runId);
          await expect(handle(runId)).rejects.toMatchObject({ status: 403 });
          await run(app.db, "update runs set beneficiary_id=? where id=?", userId, runId);
        }
        const out = await handle(runId);
        expect(out).toHaveProperty("summary");
        await run(app.db, "update runs set status='done' where id=?", runId);
        const job = await getRun(app, runId);
        if (kind === "quality-audit") expect(job.output.levelCheck).toMatchObject({ verdict: "ok" });
        if (kind === "outcome-review") expect(job.output.personalReview).toMatchObject([{ answers: [{ run_id: ownAnswer }] }]);
      }
      expect(model.mock.calls.map(c => c[1].role)).toEqual(["work-state", "wiki-checker", "outcome-reviewer"]);
      expect(await one(app.db, "select 1 from items where user_id=? and kind='line' and title=?", userId, "项目 A 演练")).toBeTruthy();
      expect(await one(app.db, "select 1 from reply_tasks where title='查询演练'")).toBeUndefined();
      expect(await one(app.db, "select 1 from quality_audits where space_id=?", spaceId)).toBeUndefined();
      expect((await start("work-state")).statusCode).toBe(403);
    } finally { model.mockRestore(); account.mockRestore(); }
  });

  it("参会成员能从可读的会议材料发起查证，查证结果不发到会上或写进全场记录", async () => {
    const userId = "attendee", peer = "another";
    for (const id of [userId, peer]) {
      await createUser(app, { id, name: id });
      await linkIdentity(app, id, "lark", `ou_${id}`, { kind: "alias" });
      await addMember(app, team, id, "reader");
    }
    const me = await headers(userId), other = await headers(peer);
    const doc = await upsertSource(app, { spaceId: team, kind: "meeting", uri: "lark:meeting:drill", title: "季度演练", text: "演练还缺哪些资料？" });
    const at = new Date().toISOString();
    const people = JSON.stringify([{ id: "ou_attendee", name: "小林" }, { id: "ou_another", name: "小周", bot: true }]);
    await run(app.db, `insert into lark_meetings(meeting_id,status,participants,space_id,source_id,plan,started_at,updated_at)
      values('drill','listening',?,?,?,?,?,?)`, people, team, doc.id, JSON.stringify({ proactive: true, proactiveMax: 1 }), at, at);
    const url = `/api/listen/meeting-check/${doc.id}`;
    const available = async () => (await server.inject({ method: "GET", url, headers: me })).json().available;
    const start = (h = me) => server.inject({ method: "POST", url, headers: h, payload: { userId: peer } });
    const assist = (listen: boolean) => setAssist(app, { people: { [peer]: { listen: true },
      [userId]: { listen, uses: ["shared"], perDay: 1 } } });
    const account = vi.spyOn(accounts, "routineUseProblem").mockResolvedValue(null);
    const model = vi.spyOn(runner, "runRole").mockImplementation(async (_app, input) => {
      expect(input).toMatchObject({ userId, role: "intake-meeting-check", spaces: [team], readScope: [team],
        noExtraMcp: true, fullAccess: false, investigationTools: ["read_source", "search", "meeting_suggest"] });
      const allowed = runner.loadRole("intake-meeting-check", app).tools;
      expect(allowed).toEqual(["read_source", "search", "meeting_suggest"]);
      const ctx: ToolContext = { app, userId, spaceId: team, runId: input.runId, actor: "agent", role: "intake-meeting-check", tools: new Set(allowed), spaces: [team] };
      expect(await contextToolNames(ctx)).toContain("meeting_suggest");
      const suggestion = { point: "演练要补什么", basis: "见清单第二行", answer: "请补上联系人。" };
      const submit = () => callTool(ctx, "meeting_suggest", suggestion);
      expect((await callTool({ ...ctx, userId: peer }, "meeting_suggest", suggestion)).isError).toBe(true);
      await run(app.db, "update lark_meetings set participants='[]' where meeting_id='drill'");
      expect((await submit()).isError).toBe(true);
      await run(app.db, "update lark_meetings set participants=? where meeting_id='drill'", people);
      await assist(false);
      expect((await submit()).isError).toBe(true);
      await assist(true);
      const result = await submit();
      expect(result.isError, result.text).toBe(false);
      expect((await submit()).text).toContain("已经交过");
      expect((await callTool(ctx, "meeting_suggest", { ...suggestion, point: "下周的时间" })).text).toContain("上限");
      return { text: "核对完毕" } as Awaited<ReturnType<typeof runner.runRole>>;
    });
    try {
      expect(await available()).toBe(false);
      await assist(true);
      expect(await available()).toBe(true);
      expect((await start(other)).statusCode).toBe(403);
      await setVisibility(app, doc.id, "restricted");
      expect(await available()).toBe(false);
      expect((await start()).statusCode).toBe(403);
      await setVisibility(app, doc.id, "space");
      await run(app.db, "update lark_meetings set plan='{}' where meeting_id='drill'");
      expect((await start()).statusCode).toBe(403);
      await run(app.db, "update lark_meetings set plan=? where meeting_id='drill'", JSON.stringify({ proactive: true, proactiveMax: 1 }));
      const response = await start();
      expect(response.statusCode, response.body).toBe(200);
      const id = response.json().runId;
      expect((await start()).json().runId).toBe(id);
      await run(app.db, "update runs set status='running' where id=?", id);
      const job = await getRun(app, id);
      expect(job.input).toMatchObject({ memberMeeting: doc.id, routine: true, accountUses: ["shared"] });
      const handle = () => __testHandlers.get(job.kind)!({ app, run: job, signal: new AbortController().signal, event() {}, output() {} });
      await run(app.db, "update lark_meetings set status='ended' where meeting_id='drill'");
      await expect(handle()).rejects.toMatchObject({ status: 403 });
      await run(app.db, "update lark_meetings set status='listening' where meeting_id='drill'");
      await run(app.db, "update runs set identity_id='owner' where id=?", id);
      await expect(handle()).rejects.toMatchObject({ status: 403 });
      await run(app.db, "update runs set identity_id=? where id=?", userId, id);
      await expect(handle()).resolves.toMatchObject({ summary: expect.stringContaining("请补上联系人") });
      expect(model).toHaveBeenCalledTimes(1);
      expect((await getRun(app, id)).output.meetingFindings).toHaveLength(1);
      expect(await one(app.db, "select answers from lark_meetings where meeting_id='drill'")).toEqual({ answers: "{}" });
      await run(app.db, "update runs set status='done' where id=?", id);
      expect((await start()).statusCode).toBe(403);
    } finally { model.mockRestore(); account.mockRestore(); }
  });

  it("可见、改周期、立即运行独立；设置不泄露隐藏规则的定时行或成员私有参数", async () => {
    const jobs = await saveRole(app, { id: "job-runner", name: "运行定时任务", scope: "global", permissions: ["settings.assistant.view", "schedules.run", "rules.view"] });
    const read = await saveRole(app, { id: "job-viewer", name: "看定时任务", scope: "global", permissions: ["settings.assistant.view"] });
    for (const [id, role] of [["operator", jobs.id], ["spectator", read.id]]) {
      await createUser(app, { id, name: id, role });
      await addMember(app, team, id, "reader");
    }
    let count = 0;
    registerScheduleKind("example-check", () => { count++; });
    await upsertSchedule(app, { id: "example-check", kind: "example-check", cron: "0 1 * * *", enabled: false, config: { privateParam: "not-for-members" } });
    const sharedRule = (spaceId: string) => saveRule(app, { spaceId, name: "例行通知", description: "提醒", enabled: true,
      trigger: { event: "schedule", cron: "0 9 * * *", once: "event", waitMinutes: 0, unless: [] }, conditions: null, judge: "code", actions: [{ type: "notify", urgent: false }] }, "user", "owner");
    const secret = `rule:${(await sharedRule(hidden)).id}`, visible = `rule:${(await sharedRule(team)).id}`;
    stopScheduler(app);
    const operator = await headers("operator"), spectator = await headers("spectator");
    const listed = (await server.inject({ method: "GET", url: "/api/schedules", headers: operator })).json();
    const row = (id: string) => listed.schedules.find((s: { id: string }) => s.id === id);
    expect(row("example-check")).toMatchObject({ canRun: true, canEdit: false, canConfigure: false });
    expect(row("example-check")).not.toHaveProperty("config");
    expect(row(secret)).toBeUndefined();
    expect(listed.next).not.toHaveProperty(secret);
    expect(row(visible)).toMatchObject({ canRun: false, canEdit: false });
    const now = (id: string, headers: { authorization: string }) => server.inject({ method: "POST", url: `/api/schedules/${id}/run`, headers });
    expect((await now("example-check", spectator)).statusCode).toBe(403);
    expect((await now(secret, operator)).statusCode).toBe(404);
    expect((await now(visible, operator)).statusCode).toBe(403);
    expect(count).toBe(0);
    expect((await now("example-check", operator)).json()).toEqual({ ok: true });
    expect(count).toBe(1);
    expect((await server.inject({ method: "PUT", url: "/api/schedules/example-check", headers: operator, payload: { enabled: true } })).statusCode).toBe(403);
  });
});
