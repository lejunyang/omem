import { afterAll, describe, expect, it } from "vitest";
import { boot } from "../../../../src/main.ts";
import { one } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser } from "../../../../src/core/users.ts";
import { stopWorker } from "../../../../src/kernel/agent/run/runs.ts";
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
