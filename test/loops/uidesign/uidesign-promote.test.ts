import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import Fastify from "fastify";
import "../../../src/kernel/agent/jobs.ts";
import { answerAsk, createAsk, getAsk } from "../../../src/kernel/asks/asks.ts";
import { __testHandlers, addRunEvent, createRun, getRun, setRunOutput } from "../../../src/kernel/agent/run/runs.ts";
import { releaseAll } from "../../../src/kernel/agent/session/sessions.ts";
import { createThread, threadMessages } from "../../../src/kernel/agent/session/threads.ts";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { one, run, dbLater } from "../../../src/core/db.ts";
import { createSpace, updateSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../src/core/users.ts";
import { now } from "../../../src/core/util.ts";
import { itemEvents, upsertItem } from "../../../src/context/items/store.ts";
import { loadPlugins } from "../../../src/kernel/modules/plugins/registry.ts";
import { onProtoStage, promoteProto, recordStage, settleProtoPromotion, visiblePromotionIds, watchPromotions } from "../../../src/loops/uidesign/protos/promote.ts";
import { confirmProto, deliveryPackage, getProto, handoffProto, protoStatusText, protoVersions } from "../../../src/loops/uidesign/protos/index.ts";
import { registerUiDesignProtoRoutes } from "../../../src/loops/uidesign/http/protos.ts";
import { startServer } from "../../../src/app/http/server.ts";
import type { ProtoStageRecord } from "../../../src/loops/uidesign/protos/index.ts";
import { rested, testApp } from "../../helpers.ts";

const app = await testApp();
let repoDir = "";
let server: Awaited<ReturnType<typeof startServer>>;
const node = process.execPath;
const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
const gitIn = (...args: string[]) => execFileSync("git", args, { cwd: repoDir, encoding: "utf8", env }).trim();
const owner: ToolContext = { app, userId: "owner", actor: "user", runId: null, spaceId: "shop", spaces: null, tools: null };
const heard: ProtoStageRecord[] = [];

/** A prototype the prototyper handed one version of (its branch proto/<id> with one commit), waiting to be confirmed. */
async function seedProto(id: string, itemId: string | null, conversationId: string | null) {
  gitIn("checkout", "-q", "-b", `proto/${id}`);
  mkdirSync(join(repoDir, "src", "refund"), { recursive: true });
  writeFileSync(join(repoDir, "src", "refund", "Withdraw.vue"), "<template><button>撤回</button></template>\n");
  gitIn("add", "-A");
  gitIn("commit", "-q", "-m", "原型第 1 版");
  const sha = gitIn("rev-parse", "HEAD");
  gitIn("checkout", "-q", "main");
  const at = now();
  await run(app.db, `insert into uidesign_protos(id,space_id,repo_space_id,title,request,created_by,conversation_id,item_id,brief_id,designer,carrier,branch,base,status,version,confirmed_version,preview_id,holder_run_id,run_id,session_id,handoff,created_at,updated_at)
    values(?,?,?,?,?,?,?,?,null,null,'repo',?,?,'review',1,null,null,null,null,null,?,?,?)`,
    id, "shop", "shop-web", "退款撤回弹窗", "退款详情页加撤回入口和确认弹窗", "owner", conversationId, itemId, `proto/${id}`, gitIn("rev-parse", "main"),
    JSON.stringify({ done: "撤回按钮和确认弹窗", apis: [{ method: "post", path: "/api/refund/withdraw", request: "{ refundId }", response: "{ ok: true }" }], deviations: ["失败提示用 Alert"], version: 1, at }), at, at);
  await run(app.db, `insert into uidesign_proto_versions(id,proto_id,seq,commit_sha,run_id,note,scenes,checks,files,failing,ask_ids,confirmed_by,confirmed_at,created_at,updated_at)
    values(?,?,1,?,null,?,?,?,?,0,null,null,null,?,?)`, `udv-${id}`, id, sha, "撤回按钮和确认弹窗",
    JSON.stringify([{ name: "pending", title: "审核中可撤回", path: "/refund/1", url: null, opened: true }, { name: "failed", title: "撤回失败", path: "/refund/1", url: null, opened: true }]),
    JSON.stringify({ quick: null, lint: { skipped: "没有规范" }, pages: { captured: 0, errors: 0, warns: 0 }, scenes: { total: 2, opened: 2, failed: 0, unchecked: 0 } }),
    JSON.stringify(["src/refund/Withdraw.vue"]), at, at);
}

async function revise(id: string) {
  const at = now();
  await run(app.db, `insert into uidesign_proto_versions(id,proto_id,seq,commit_sha,note,scenes,checks,files,created_at,updated_at)
    select ?,proto_id,2,'v2',?,scenes,checks,files,?,? from uidesign_proto_versions where proto_id = ? and seq = 1`,
    `udv-${id}-2`, "改为侧栏", at, at, id);
  await run(app.db, "update uidesign_protos set version = 2, status = 'review', handoff = ? where id = ?", JSON.stringify({ done: "改为侧栏", version: 2, at }), id);
}

const web = Fastify();
registerUiDesignProtoRoutes(web, app, (req) => String(req.headers["x-user"]));
const as = (user: string, method: "GET" | "POST", url: string, payload?: object) => web.inject({ method, url, headers: { "x-user": user }, ...(payload ? { payload } : {}) });

beforeAll(async () => {
  app.config.agents.profiles.push({ id: "fake", name: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "review" }, idleTimeoutMs: 60000 } as never);
  app.config.agents.default = "fake";
  app.config.agents.autoAdvance.taskLoop = false;
  app.config.agents.autoAdvance.codeRounds = 1;
  app.config.review = { rereviewAllEvery: 2, checks: {} } as never;
  repoDir = mkdtempSync(join(tmpdir(), "omem-promote-"));
  writeFileSync(join(repoDir, "check.mjs"), "process.exit(0);\n");
  // The repository's promote check: no mock left in what ships (here: no file named mock in src).
  writeFileSync(join(repoDir, "no-mock.mjs"), `import { existsSync } from "node:fs"; process.exit(existsSync("src/mock.ts") ? 1 : 0);\n`);
  writeFileSync(join(repoDir, "README.md"), "示例商城\n");
  gitIn("init", "-q", "-b", "main");
  gitIn("add", "-A");
  gitIn("commit", "-q", "-m", "init");
  await createSpace(app, { id: "shop", name: "示例商城" });
  await createSpace(app, { id: "shop-web", name: "示例商城前端", kind: "repo", rootPath: repoDir, parentId: "shop" });
  await updateSpace(app, "shop-web", { settings: { setupCommand: "none", checkCommand: `"${node}" check.mjs`, previewCommands: `原型: "${node}" -e 0`, uidesign: { repoProto: {
    command: "原型", paths: ["src/**"], promote: { skill: "shop-promote", check: `"${node}" no-mock.mjs` },
  } } } });
  await loadPlugins(app, undefined, (m) => m.id === "uidesign");
  server = await startServer(app, { port: 0, quiet: true });
  watchPromotions(app);
  onProtoStage((_app, _p, r) => void heard.push(r));
}, 60_000);
afterAll(async () => {
  await web.close();
  await releaseAll();
  await server?.close();
  await rested();
  app.db.close();
});

describe("原型转正", () => {
  it("四档：没确认不能转正、不跳档、Agent 不能宣布、没有交办权被拒；交办评审通过进 migrated；后两档由人确认", async () => {
    const conv = await createThread(app, { spaceId: "shop", channel: "web", userId: "owner" });
    const item = await upsertItem(app, undefined, { spaceId: "shop", title: "退款详情页加撤回入口" }, "user");
    await seedProto("udptest1", item.id, conv.id);

    // Not confirmed yet: no promotion, no later stage.
    await expect(promoteProto(app, { userId: "owner", id: "udptest1" })).rejects.toThrow(/还没确认|还没有确认/);
    await expect(() => recordStage(app, "udptest1", "migrated", { kind: "person", userId: "owner" }, { note: "迁好了" })).rejects.toThrow(/不能跳档/);

    // Confirming the version is the first stage.
    await confirmProto(app, "owner", "udptest1", 1);
    let p = await getProto(app, "udptest1");
    expect(p).toMatchObject({ status: "confirmed", stage: "confirmed", stages: [{ stage: "confirmed", by: "owner", via: "person", version: 1 }] });

    // An Agent declares none of them; a person does not skip, and says on what grounds.
    await expect(() => recordStage(app, "udptest1", "integrated", { kind: "agent" })).rejects.toThrow(/不能由 Agent 自己宣布/);
    await expect(() => recordStage(app, "udptest1", "gated", { kind: "agent" })).rejects.toThrow(/不能由 Agent 自己宣布/);
    await expect(() => recordStage(app, "udptest1", "integrated", { kind: "person", userId: "owner" }, { note: "联调过了" })).rejects.toThrow(/不能跳档/);
    await expect(() => recordStage(app, "udptest1", "migrated", { kind: "person", userId: "owner" })).rejects.toThrow(/说明/);
    await expect(() => recordStage(app, "udptest1", "gated", { kind: "host" }, { check: { command: "x", ok: true } })).rejects.toThrow();

    // A member without the right to delegate coding is refused.
    await createUser(app, { id: "lin", name: "小林" });
    await addMember(app, "shop", "lin", "contributor");
    await addMember(app, "shop-web", "lin", "contributor");
    const lin: ToolContext = { ...owner, userId: "lin" };
    const refused = await callTool(lin, "uidesign_proto_promote", { proto: "udptest1" });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("code.delegate");
    await expect(promoteProto(app, { userId: "lin", id: "udptest1" })).rejects.toThrow(/code\.delegate/);

    // The owner promotes it: the host writes the task from the delivery package and the repository's conventions.
    // Without a library copy the task still includes the checklist shipped with the module.
    const checklist = join(app.libraryDir, "_skills", "uidesign-promote", "SKILL.md");
    renameSync(checklist, checklist + ".bak");
    const res = await callTool(owner, "uidesign_proto_promote", { proto: "udptest1", note: "撤回接口已经有了，权限接口还没定" })
      .finally(() => renameSync(checklist + ".bak", checklist));
    expect(res.isError, res.text).toBe(false);
    p = await getProto(app, "udptest1");
    const runId = p.promote!.runId;
    expect(res.text).toContain(runId);
    const r = await getRun(app, runId);
    const task = String(r.input.task);
    for (const part of ["# 原型转正：退款撤回弹窗", "原型 udptest1 第 1 版", "proto/udptest1", "审核中可撤回（pending）", "从最新主干", "演示依赖", "未接入", "视觉和各状态以确认的版本为准", "Mock 和演示代码不进线上产物",
      "技能 shop-promote", "原型转正检查表（技能 uidesign-promote", "切换时重新挂载", "上线门禁", "POST /api/refund/withdraw", "失败提示用 Alert", "撤回接口已经有了，权限接口还没定"])
      expect(task, part).toContain(part);
    expect(r.input.checks).toEqual({ "shop-web": `"${node}" check.mjs && "${node}" no-mock.mjs` });
    expect(r.input.startCommits).toEqual({ "shop-web": gitIn("rev-parse", "main") });
    expect(r.input.itemId).toBe(item.id);
    expect(p.promote).toMatchObject({ by: "owner", version: 1, promoteCheck: `"${node}" no-mock.mjs`, skill: "shop-promote" });
    await expect(promoteProto(app, { userId: "owner", id: "udptest1" })).rejects.toThrow(/已经有一个转正交办/);

    // The fake coder codes, the checks run, the one review check approves: the prototype is migrated.
    await run(app.db, "update runs set status = 'running' where id = ?", runId);
    const out = await __testHandlers.get("code")!({ app, run: await getRun(app, runId), signal: new AbortController().signal,
      event: (type, data) => dbLater(() => addRunEvent(app, runId, type, data)), output: (data) => setRunOutput(app, runId, data) }) as { verdict: string };
    expect(out.verdict).toBe("approved");
    await setRunOutput(app, runId, { verdict: out.verdict });
    await run(app.db, "update runs set status = 'done', finished_at = ? where id = ?", now(), runId);
    await app.emit({ type: "run", runId, status: "done" });
    await vi.waitFor(async () => expect((await getProto(app, "udptest1")).stage).toBe("migrated"), { timeout: 10_000 });
    p = await getProto(app, "udptest1");
    const migrated = p.stages.find((s) => s.stage === "migrated")!;
    expect(migrated).toMatchObject({ by: "host", via: "host", runId, version: 1 });
    expect(migrated.note).toContain("评审通过");
    expect(p.promote!.gateCheck).toMatchObject({ command: `"${node}" no-mock.mjs`, ok: true });
    expect(migrated.check).toMatchObject({ ok: true });
    expect(heard.map((h) => h.stage)).toEqual(["confirmed", "migrated"]);
    expect((await threadMessages(app, conv.id, { limit: 30 })).map((m) => m.text).join("\n")).toContain("前端迁移完成");

    // The last two by a person, each with a note; never back.
    await recordStage(app, "udptest1", "integrated", { kind: "person", userId: "owner" }, { note: "撤回和权限接口都联调过" });
    await expect(() => recordStage(app, "udptest1", "migrated", { kind: "person", userId: "owner" }, { note: "再记一次" })).rejects.toThrow(/往回/);

    // Over HTTP: the four stages in the answer; a person confirms the last one; someone who cannot read it gets 404.
    await createUser(app, { id: "wang", name: "小王" });
    expect((await as("wang", "POST", "/api/uidesign/protos/udptest1/stage", { stage: "gated", note: "上线了" })).statusCode).toBe(404);
    const gated = (await as("owner", "POST", "/api/uidesign/protos/udptest1/stage", { stage: "gated", note: "线上产物检查过，没有 Mock" })).json();
    expect(gated.progress.current).toBe("gated");
    expect(gated.progress.steps.map((s: { stage: string; done: boolean }) => [s.stage, s.done])).toEqual([["confirmed", true], ["migrated", true], ["integrated", true], ["gated", true]]);
    const view = (await as("owner", "GET", "/api/uidesign/protos/udptest1")).json();
    expect(view.progress.steps[3].record).toMatchObject({ by: "owner", note: "线上产物检查过，没有 Mock" });


    // Each stage is on the item's timeline.
    const timeline = (await itemEvents(app, item.id)).map((e) => e.text).join("\n");
    for (const s of ["原型确认", "前端迁移完成", "真实接口接入完成", "上线检查通过", "开始转成正式代码"]) expect(timeline).toContain(s);
    const status = (await callTool(owner, "uidesign_proto_status", { proto: "udptest1" })).text;
    expect(status).toContain("## 完成度：上线检查通过");

    const url = "/api/uidesign/protos/udptest1";
    // Older records had numbers only on the confirmation and migration, not on the human steps.
    const old = await getProto(app, "udptest1");
    await run(app.db, "update uidesign_protos set stages = ?, promote = ? where id = ?",
      JSON.stringify(old.stages.map(s => s.via === "person" && s.stage !== "confirmed" ? { ...s, version: undefined } : s)),
      JSON.stringify({ ...old.promote, by: "lin" }), old.id);
    expect((await as("lin", "GET", url)).json().can.stage).toBe(true);
    // Review has passed but the work still waits for the branch to be confirmed.
    await revise("udptest1");
    const updated = (await as("owner", "POST", url + "/confirm", { version: 2 })).json();
    expect(updated.progress).toMatchObject({ current: "confirmed", next: "migrated", canStart: false });
    expect(updated.progress.history[0]).toMatchObject({ version: 1, jobs: [{ runId, ended: false }] });
    expect(updated.progress.history[0].stages.at(-1)).toMatchObject({ stage: "gated", note: "线上产物检查过，没有 Mock" });
    expect((await as("owner", "POST", url + "/promote", { version: 2 })).statusCode).toBe(409);
    expect((await as("owner", "POST", url + "/stage", { version: 1, stage: "migrated", note: "旧页提交" })).statusCode).toBe(409);

    await setRunOutput(app, runId, { appliedAt: now() });
    expect((await as("owner", "GET", url)).json().progress.canStart).toBe(true);
    expect((await as("lin", "GET", url)).json().can).toMatchObject({ promote: false, stage: false });
    expect((await as("lin", "POST", url + "/stage", { stage: "migrated", note: "旧交办发起人" })).statusCode).toBe(403);
    expect((await as("lin", "POST", url + "/promote", {})).statusCode).toBe(403);
    expect((await as("wang", "POST", url + "/promote", { version: 2 })).statusCode).toBe(404);
    expect((await as("owner", "POST", url + "/promote", { version: 1 })).statusCode).toBe(409);
    expect((await callTool(owner, "uidesign_proto_promote", { proto: "udptest1", version: 1 })).isError).toBe(true);
    const raced = await Promise.all([as("owner", "POST", url + "/promote", { version: 2 }), as("owner", "POST", url + "/promote", { version: 2 })]);
    expect(raced.map(r => r.statusCode).sort()).toEqual([200, 409]);
    const second = raced.find(r => r.statusCode === 200)!.json().runId;
    expect(second).not.toBe(runId);
    expect((await getRun(app, second)).input.uidesignPromote).toEqual({ protoId: "udptest1", version: 2 });
    expect((await one<{ n: number }>(app.db, "select count(*) n from runs where kind='code' and title = ?", "转正：退款撤回弹窗"))?.n).toBe(2);
    const fresh = (await as("owner", "GET", url)).json();
    expect(fresh.progress.history.map((x: { version: number }) => x.version)).toEqual([2, 1]);
    expect(fresh.progress.history[1].jobs[0]).toMatchObject({ runId, ended: true });
    expect(fresh.progress.history[1].stages[1].check).toMatchObject({ ok: true });
    expect(fresh.progress.history[1].stages[2].note).toBe("撤回和权限接口都联调过");
    expect(fresh.progress.current).toBe("confirmed");
    expect((await callTool(owner, "uidesign_proto_status", { proto: "udptest1" })).text).toContain(runId);
    await setRunOutput(app, second, { verdict: "approved", appliedAt: now() });
    await run(app.db, "update runs set status = 'done', finished_at = ? where id = ?", now(), second);
    expect(await settleProtoPromotion(app, "udptest1")).toMatchObject({ stage: "migrated", stages: [{ version: 2 }, { version: 2, runId: second }] });
    expect((await as("owner", "POST", url + "/promote", {})).statusCode).toBe(409);

  }, 240_000);

  it("交付包没存下时保留待确认状态，重试能交付同一版", async () => {
    const id = "udpretry";
    await seedProto(id, null, null);
    const holder = await createRun(app, { userId: "owner", kind: "agent", spaceId: "shop-web", title: "退款撤回弹窗" });
    const card = await createAsk(app, {
      runId: holder.id, userId: "owner", question: "确认原型第一版？", options: [{ label: "确认这一版" }], allowText: false,
      context: { handler: "uidesign-proto-confirm", protoId: id, version: 1 },
    });
    await run(app.db, "update uidesign_protos set run_id = ? where id = ?", holder.id, id);
    await run(app.db, "update uidesign_proto_versions set run_id = ?, ask_ids = ? where proto_id = ?", holder.id, JSON.stringify([card.id]), id);
    const artifacts = await import("../../../src/kernel/agent/run/artifacts.ts");
    const save = vi.spyOn(artifacts, "attachBytes").mockRejectedValue(new Error("产物空间不足"));
    try {
      await expect(confirmProto(app, "owner", id, 1)).rejects.toThrow("产物空间不足");
      await expect(answerAsk(app, card.id, { by: "owner", choice: 0 })).rejects.toThrow("产物空间不足");
    } finally {
      save.mockRestore();
    }
    expect(await getProto(app, id)).toMatchObject({ status: "review", confirmedVersion: null, stage: null });
    expect((await protoVersions(app, id))[0].confirmedAt).toBeNull();
    expect((await getAsk(app, card.id)).status).toBe("pending");
    expect((await answerAsk(app, card.id, { by: "owner", choice: 0 })).status).toBe("answered");
    const result = await confirmProto(app, "owner", id, 1);
    expect(result.proto).toMatchObject({ status: "confirmed", confirmedVersion: 1, stage: "confirmed" });
    await expect(handoffProto(app, holder.id, { done: "确认后才补的说明" })).rejects.toThrow(/已经确认/);
    const files = await artifacts.listArtifacts(app, holder.id);
    expect(files).toHaveLength(1);
    expect(files[0].url).toMatch(/^\/api\/artifacts\//);
    const draft = { ...result.proto, version: 2, handoff: { done: "改为侧栏", version: 2, at: now() } };
    const pack = await deliveryPackage(app, draft, result.version);
    expect(pack).toContain("POST /api/refund/withdraw");
    expect(pack).not.toContain("改为侧栏");
    const late = { ...result.proto, handoff: { done: "确认后才补的说明", version: 1, at: "2099-01-01T00:00:00Z" } };
    expect(await deliveryPackage(app, late, result.version)).toBe(pack);
    const pulled = await deliveryPackage(app, draft, { ...result.version, runId: "rremote" });
    expect(pulled).toContain(result.version.note);
    expect(pulled).not.toContain("改为侧栏");
  });

  it("新版的交付说明不能混进旧版，旧版转正通过也不能替新版记迁移完成", async () => {
    const id = "udprevised";
    await seedProto(id, null, null);
    const first = await confirmProto(app, "owner", id, 1);
    const { runId } = await promoteProto(app, { userId: "owner", id });
    await revise(id);
    const pack = await deliveryPackage(app, await getProto(app, id), first.version);
    expect.soft(pack).not.toContain("改为侧栏");
    expect.soft(pack).toContain(first.version.note);
    await confirmProto(app, "owner", id, 2);
    await setRunOutput(app, runId, { verdict: "approved" });
    await run(app.db, "update runs set status = 'done', finished_at = ? where id = ?", now(), runId);
    expect(await settleProtoPromotion(app, id)).toMatchObject({ stage: "confirmed", confirmedVersion: 2, stages: [{ stage: "confirmed", version: 2 }] });
    const details = (await as("owner", "GET", `/api/uidesign/protos/${id}`)).json();
    expect(details.progress.history[0]).toMatchObject({ version: 1, jobs: [{ ended: false, runId }] });
    expect(details.progress.history[0].stages.at(-1)).toMatchObject({ version: 1, stage: "migrated" });
    expect(details.progress.canStart).toBe(false);
  });

  it("丢弃已过评审的分支后可重做。旧交办的依据、迟到的决定和检查不能记到新交办", async () => {
    const id = "udpagain";
    const url = `/api/uidesign/protos/${id}`;
    await seedProto(id, null, null);
    await confirmProto(app, "owner", id, 1);
    const first = await promoteProto(app, { userId: "owner", id });
    await setRunOutput(app, first.runId, { verdict: "approved" });
    await run(app.db, "update runs set status = 'done', finished_at = ? where id = ?", now(), first.runId);
    expect((await settleProtoPromotion(app, id)).stage).toBe("migrated");
    await setRunOutput(app, first.runId, { discardedAt: now(), pushed: [{ space: "shop-web", at: now() }] });
    expect((await as("owner", "POST", url + "/promote", { version: 1 })).statusCode).toBe(409);
    await setRunOutput(app, first.runId, { pushed: [] });
    const next = (await as("owner", "POST", url + "/promote", { version: 1, promoteRunId: first.runId })).json();
    expect(next.progress.current).toBe("confirmed");
    expect(next.progress.history[0].jobs[1].stages.at(-1)).toMatchObject({ stage: "migrated", runId: first.runId });
    expect((await as("owner", "POST", url + "/stage", { version: 1, promoteRunId: first.runId, stage: "migrated", note: "旧页" })).statusCode).toBe(409);
    await app.emit({ type: "run", runId: first.runId, status: "done" });
    expect(await getProto(app, id)).toMatchObject({ stage: "confirmed", promote: { runId: next.runId } });
    await setRunOutput(app, next.runId, { discardedAt: now() });
    await run(app.db, "update runs set status = 'cancelled' where id = ?", next.runId);
    expect((await as("owner", "POST", url + "/promote", { version: 1, promoteRunId: first.runId })).statusCode).toBe(409);
  });

  it("转正历史分批核对交办，任何一轮超出权限或收回查看权后都不可见", async () => {
    const user = "history-reader", at = now();
    await createUser(app, { id: user, name: "小王" });
    await addMember(app, "shop", user, "editor");
    const add = async (id: string, scope: string[], root?: string) => {
      await run(app.db, "insert into runs(id,kind,space_id,user_id,status,title,input,scope,created_at,finished_at) values (?,'code','shop','owner','done',?,?,?,?,?)",
        id, id, JSON.stringify({ continueFrom: root }), JSON.stringify(scope), at, at);
    };
    await add("first", ["shop"]);
    await add("first-2", ["shop"], "first");
    await add("restricted", ["shop"]);
    await add("restricted-2", ["shop", "personal"], "restricted");
    await add("hidden", ["personal"]);
    await add("last", ["shop"]);
    const roots = ["first", "first-2", "restricted", "hidden", ...Array.from({ length: 196 }, (_, i) => "missing-" + i), "last"];
    expect(await visiblePromotionIds(app, user, [])).toBeUndefined();
    const reads = vi.spyOn(await import("../../../src/core/db.ts"), "all");
    try {
      expect(await visiblePromotionIds(app, user, roots)).toEqual(new Set(["first", "last"]));
      const batches = reads.mock.calls.filter(([, , ...args]) => args.includes("first") || args.includes("last"));
      expect(batches).toHaveLength(2);
      for (const [, sql] of batches) expect(sql).toMatch(/^select id from runs /);
    } finally { reads.mockRestore(); }
    await run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by,updated_at) values(?,?,?,?,?,?,?,?)",
      user, "code.work.view", "space", "shop", "deny", at, "owner", at);
    expect(await visiblePromotionIds(app, user, roots)).toEqual(new Set());
  });

  it("设计同学能确认完成度，看不到交办时不返回运行、分支和检查命令，旧页面也不能确认新交办", async () => {
    const id = "udprestricted", user = "designer", url = `/api/uidesign/protos/${id}`;
    await seedProto(id, null, null);
    await createUser(app, { id: user, name: "小苏" });
    await addMember(app, "shop", user, "contributor");
    const at = now();
    await run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by,updated_at) values(?,?,?,?,?,?,?,?)",
      user, "code.work.view", "space", "shop", "deny", at, "owner", at);
    await run(app.db, "update uidesign_protos set designer = ? where id = ?", user, id);
    await confirmProto(app, "owner", id, 1);
    const approve = async () => {
      const { proto, runId } = await promoteProto(app, { userId: "owner", id, branch: "feat/restricted" });
      await setRunOutput(app, runId, { verdict: "approved", repos: [{ space: "shop-web", check: { command: proto.promote!.checkCommand, code: 0 } }] });
      await run(app.db, "update runs set status = 'done', finished_at = ? where id = ?", now(), runId);
      const done = await settleProtoPromotion(app, id);
      expect(done.promote!.gateCheck?.ok).toBe(true);
      return runId;
    };
    const first = await approve();
    const before = (await as(user, "GET", url)).json();
    expect(before.can.stage).toBe(true);
    expect(before.progress).toMatchObject({ attempt: 1, promote: null, next: "integrated" });
    expect(JSON.stringify(before)).not.toContain(first);
    await setRunOutput(app, first, { discardedAt: now() });
    const second = await approve();
    const after = await as(user, "GET", url);
    const text = await protoStatusText(app, user, id);
    const listing = (await as(user, "GET", "/api/uidesign/protos?space=shop")).body;
    for (const v of [first, second, "feat/restricted", "no-mock.mjs"]) {
      expect(after.body).not.toContain(v);
      expect(listing).not.toContain(v);
      expect(text).not.toContain(v);
    }
    const body = { version: 1, stage: "integrated", note: "已联调" };
    expect((await as(user, "POST", url + "/stage", { ...body, attempt: before.progress.attempt })).statusCode).toBe(409);
    expect((await as(user, "POST", url + "/stage", { ...body, attempt: after.json().progress.attempt })).statusCode).toBe(200);
  });

  it("原交办失败仍从原单重试，明确丢弃后可重来。旧记录只按运行里的明确版本归属", async () => {
    const id = "udplegacy";
    const url = `/api/uidesign/protos/${id}`;
    await seedProto(id, null, null);
    await confirmProto(app, "owner", id, 1);
    const { runId } = await promoteProto(app, { userId: "owner", id });
    await run(app.db, "update runs set status = 'failed' where id = ?", runId);
    await run(app.db, "update uidesign_protos set promote = ? where id = ?", JSON.stringify({ runId, by: "owner", at: now() }), id);
    const view = async () => (await as("owner", "GET", url)).json().progress;
    expect((await view()).history[0]).toMatchObject({ version: 1, jobs: [{ runId, ended: false }] });
    await expect(promoteProto(app, { userId: "owner", id })).rejects.toThrow(/交办/);
    await setRunOutput(app, runId, { discardedAt: now() });
    expect((await view()).canStart).toBe(true);
    const delegate = await import("../../../src/loops/coding/code-delegate.ts");
    const create = delegate.queueCodeWork;
    let rolledBack = "";
    const fail = vi.spyOn(delegate, "queueCodeWork").mockImplementationOnce(async (...args) => {
      rolledBack = (await create(...args)).id;
      throw new Error("交办保存失败");
    });
    try {
      await expect(promoteProto(app, { userId: "owner", id })).rejects.toThrow("交办保存失败");
    } finally { fail.mockRestore(); }
    expect(rolledBack).toBeTruthy();
    expect(await one(app.db, "select 1 from runs where id = ?", rolledBack)).toBeFalsy();
    expect((await getProto(app, id)).promote?.runId).toBe(runId);
    const next = await as("owner", "POST", url + "/promote", {});
    expect(next.statusCode).toBe(200);
    expect((await view()).history[0].jobs.map((j: { runId: string }) => j.runId)).toEqual([next.json().runId, runId]);
    const saved = await getProto(app, id);
    await run(app.db, "update runs set input = '{}' where id = ?", saved.promote!.runId);
    await run(app.db, "update uidesign_protos set promote = ? where id = ?", JSON.stringify({ ...saved.promote, version: undefined }), id);
    await revise(id);
    await confirmProto(app, "owner", id, 2);
    const unknown = await view();
    expect(unknown.canStart).toBe(false);
    expect(unknown.history.find((h: {version: number | null}) => h.version === null).jobs[0].runId).toBe(next.json().runId);
    await expect(promoteProto(app, { userId: "owner", id })).rejects.toThrow(/交办/);
  });
});
