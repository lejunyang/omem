import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import "../../../src/kernel/agent/jobs.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { testApp } from "../../helpers.ts";
import { agentProfileSchema } from "../../../src/core/config.ts";
import { createApiToken, createUser } from "../../../src/core/users.ts";
import { releaseAll } from "../../../src/kernel/agent/session/sessions.ts";
import { startWorker, stopWorker } from "../../../src/kernel/agent/run/runs.ts";
import { getContext } from "../../../src/loops/intake/listen.ts";
import { findRule, saveRule } from "../../../src/loops/rules/store.ts";
import { requireSituation, saveSituation, situationRuleId } from "../../../src/loops/situations/settings.ts";

/**
 * A 持续跟进 rule edited as a rule (docs/v2/loops/situations.md): the rules page sets its trigger and conditions
 * directly, a new sentence leaves hand-set conditions alone until regenerated, name and on / off are the
 * same on both sides, and nobody but the owner can change it.
 */
const app = await testApp();
let server: Awaited<ReturnType<typeof startServer>>;
let tokens: { owner: string; member: string };
beforeAll(async () => {
  app.config.agents.default = "fake";
  app.config.agents.profiles = [agentProfileSchema.parse({ id: "fake", transport: "acp", command: process.execPath,
    args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "situation" } })];
  await createUser(app, { id: "member", name: "成员", role: "member" });
  tokens = { owner: await createApiToken(app, "owner", "t-owner"), member: await createApiToken(app, "member", "t-member") };
  server = await startServer(app, { port: 0, quiet: true });
  await startWorker(app);
}, 60_000);
afterAll(async () => { stopWorker(); await releaseAll(); await server?.close(); });

const call = (who: keyof typeof tokens, method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: unknown) =>
  server.inject({ method, url, headers: { authorization: `Bearer ${tokens[who]}` }, ...(payload === undefined ? {} : { payload: payload as object }) });
const byHand = { all: [{ field: "chat.name", op: "contains", value: "演练" }, { field: "sender.kind", op: "equals", value: "bot" }, { field: "message.text", op: "contains", value: "回切开始" }] };

describe("持续跟进的规则在规则页改", () => {
  it("生成后规则名就是名字；手改条件后换一句话不覆盖，重新生成才覆盖；改名、启停两边一致", async () => {
    const { context: c } = await saveSituation(app, "owner", { name: "项目 A 演练", note: "盯着回切", recognize: "群里说演练开始" });
    const id = situationRuleId(c.id);
    const generated = (await findRule(app, id))!;
    expect(generated).toMatchObject({ name: "项目 A 演练", description: "群里说演练开始", conditions: { field: "message.text", op: "contains", value: "演练开始" } });
    expect(generated.origin).not.toHaveProperty("manual");

    // The rules page sets the conditions by hand (PUT /api/rules/situation:<id>).
    const put = await call("owner", "PUT", `/api/rules/${id}`, { ...generated, conditions: byHand, judge: "code" });
    expect(put.statusCode, put.body).toBe(200);
    expect(await findRule(app, id)).toMatchObject({ conditions: byHand, origin: { kind: "situation", contextId: c.id, manual: true }, actions: [{ type: "context", context: c.id }] });

    // A new sentence (from the assistant, or the follow-up's own form) keeps the hand-set conditions.
    const kept = await saveSituation(app, "owner", { id: c.id, recognize: "群里说回切开始" });
    expect(kept.conditionsKept).toBe(true);
    expect(await findRule(app, id)).toMatchObject({ description: "群里说回切开始", conditions: byHand, origin: { manual: true } });
    const viaListen = await call("owner", "PUT", `/api/listen/${c.id}`, { recognize: "群里说回切结束" });
    expect(viaListen.json()).toMatchObject({ conditionsKept: true });
    expect((await findRule(app, id))!.conditions).toEqual(byHand);

    // 重新生成条件: compiled from the sentence again, no longer marked as set by hand.
    const regen = await call("owner", "PUT", `/api/listen/${c.id}`, { regenerate: true });
    expect(regen.statusCode, regen.body).toBe(200);
    const after = (await findRule(app, id))!;
    expect(after.conditions).toEqual({ field: "message.text", op: "contains", value: "演练开始" });
    expect(after.origin).not.toHaveProperty("manual");

    // Conditions the page got from “生成条件” and left alone keep following the sentence.
    await call("owner", "PUT", `/api/listen/${c.id}`, { trigger: after.trigger, conditions: byHand, judge: "code", judgeWith: "decision", fromSentence: true });
    expect((await findRule(app, id))!.origin).not.toHaveProperty("manual");

    // Renaming the rule renames the follow-up; the list's switch pauses both.
    await call("owner", "PUT", `/api/rules/${id}`, { ...(await findRule(app, id))!, name: "项目 A 回切" });
    expect((await requireSituation(app, "owner", c.id)).name).toBe("项目 A 回切");
    expect(await findRule(app, id)).toMatchObject({ name: "项目 A 回切", origin: { name: "项目 A 回切" } });
    await call("owner", "PUT", `/api/rules/${id}`, { ...(await findRule(app, id))!, enabled: false });
    expect((await requireSituation(app, "owner", c.id)).status).toBe("paused");
    expect((await findRule(app, id))!.enabled).toBe(false);
    await saveSituation(app, "owner", { id: c.id, status: "active" });
    expect((await findRule(app, id))!.enabled).toBe(true);

    // A trigger that cannot start a follow-up is refused; the actions stay the host's.
    const schedule = await call("owner", "PUT", `/api/rules/${id}`, { ...(await findRule(app, id))!, trigger: { event: "schedule", cron: "0 9 * * *" } });
    expect(schedule.statusCode).toBe(422);
    await call("owner", "PUT", `/api/rules/${id}`, { ...(await findRule(app, id))!, actions: [{ type: "notify", urgent: true }] });
    expect((await findRule(app, id))!.actions).toEqual([{ type: "context", context: c.id }]);
    // The generic rule store still refuses it: only the follow-up's own paths write it.
    await expect(async () => saveRule(app, { ...(await findRule(app, id))!, temporary: undefined, enabled: false })).rejects.toThrow(/持续跟进的规则/);

    // Deleting from the rules page deletes the follow-up too.
    expect((await call("owner", "DELETE", `/api/rules/${id}`)).json()).toEqual({ ok: true });
    expect(await getContext(app, c.id)).toBeFalsy();
    expect(await findRule(app, id)).toBeNull();
  }, 90_000);

  it("新建时可以直接给条件、不写那句话；交给 AI 判断时要写", async () => {
    const created = await call("owner", "POST", "/api/listen", { kind: "situation", name: "值班交接", note: "交接时核对未结事项", trigger: { event: "message" }, conditions: byHand, judge: "code" });
    expect(created.statusCode, created.body).toBe(200);
    const c = created.json();
    expect(await findRule(app, situationRuleId(c.id))).toMatchObject({ name: "值班交接", description: "值班交接", conditions: byHand, origin: { manual: true } });
    const ai = await call("owner", "PUT", `/api/listen/${c.id}`, { trigger: { event: "message" }, conditions: byHand, judge: "code+ai" });
    expect(ai.statusCode).toBe(400);
    const nothing = await call("owner", "POST", "/api/listen", { kind: "situation", name: "空的", note: "说明" });
    expect(nothing.statusCode).toBe(400);
    await call("owner", "DELETE", `/api/listen/${c.id}`);
  }, 90_000);

  it("别人不能改、停或删本人的持续跟进规则", async () => {
    const { context: c } = await saveSituation(app, "owner", { name: "项目 B 演练", note: "盯着", recognize: "群里说演练开始" });
    const id = situationRuleId(c.id);
    const before = (await findRule(app, id))!;
    for (const r of [
      await call("member", "PUT", `/api/rules/${id}`, { ...before, conditions: byHand, enabled: false, name: "改掉" }),
      await call("member", "DELETE", `/api/rules/${id}`),
      await call("member", "PUT", `/api/listen/${c.id}`, { regenerate: true }),
    ]) expect(r.statusCode).toBeGreaterThanOrEqual(403);
    await expect(saveSituation(app, "member", { id: c.id, name: "改掉" })).rejects.toThrow();
    expect(await findRule(app, id)).toMatchObject({ name: "项目 B 演练", enabled: true, conditions: before.conditions });
    expect((await requireSituation(app, "owner", c.id)).name).toBe("项目 B 演练");
  }, 90_000);
});
