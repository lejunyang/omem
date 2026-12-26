import { seqFilter } from "../../../src/core/seq.ts";
import { expect, it, vi } from "vitest";
import { testApp, testHome } from "../../helpers.ts";
import { createSpace, getSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../src/core/users.ts";
import { all, run } from "../../../src/core/db.ts";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { savePersonalSkill } from "../../../src/context/skills/personal-skills.ts";
import { proposeShare } from "../../../src/context/skills/skill-share.ts";
import { answerAsk, listAsks } from "../../../src/kernel/asks/asks.ts";
import { listNotifications } from "../../../src/kernel/asks/notify.ts";
import { ensureAccountHome } from "../../../src/kernel/agent/accounts/accounts.ts";
import { saveAgentSpec, spaceSkillNames } from "../../../src/kernel/agent/prompt/specs.ts";
import * as dispatch from "../../../src/kernel/agent/run/dispatch.ts";
import { __testHandlers, createRun, getRun } from "../../../src/kernel/agent/run/runs.ts";
import { setSandboxSupportForTests } from "../../../src/kernel/agent/sandbox/sandbox.ts";
import { setAssist } from "../../../src/kernel/identity/member-assist.ts";
import { runSubjects } from "../../../src/kernel/identity/run-subjects.ts";
import { endActing, setActing } from "../../../src/loops/rules/acting.ts";
import "../../../src/kernel/agent/jobs.ts";

// 任务入队、审批和账号选择都走实际流程，模型和额度查询用替身。
vi.mock("../../../src/kernel/agent/accounts/quota.ts", async orig => ({
  ...await orig<typeof import("../../../src/kernel/agent/accounts/quota.ts")>(),
  refreshQuota: vi.fn(async () => null), afterTurn: vi.fn(),
}));

it("管理员离线时由空间管理者采纳技能，成员自己审批、用自己的账号运行并独自收到结果", async () => {
  const app = await testApp(await testHome({ agents: { default: "codex", profiles: [{ id: "codex", transport: "acp", command: process.execPath, args: ["--version"] }] } }));
  const backend = vi.spyOn(dispatch, "runBackend").mockResolvedValue({ agent: "fixture", text: "样例核对已结束", stopReason: "end_turn" });
  setSandboxSupportForTests({ ok: true, bwrap: "bwrap" });
  try {
    app.baseUrl = "http://127.0.0.1:1";
    app.config.members.ownerSeesPersonal = false;
    await createUser(app, { id: "editor", name: "提议人", role: "member" });
    await createUser(app, { id: "lead", name: "管理者", role: "member" });
    await createSpace(app, { id: "shop", name: "项目 A" });
    await addMember(app, "shop", "editor", "editor");
    await addMember(app, "shop", "lead", "manager");
    const pending = (userId: string) => listAsks(app, { userId, status: "pending" });

    await setAssist(app, { defaults: { skills: true } });
    savePersonalSkill(app, "editor", { name: "weekly", description: "整理周报", body: "只保留我的工作" }, "user");
    await proposeShare(app, "editor", { to: "shop", source: "weekly", body: "先列进度，再列风险。" }, null);
    const offer = (await pending("lead")).find(a => a.handler === "skill-share")!;
    expect(offer.answerers).toEqual(["lead"]);
    await answerAsk(app, offer.id, { by: "lead", choice: 0 });
    expect(spaceSkillNames((await getSpace(app, "shop")).settings)).toContain("weekly");

    app.config.agents.members.order = [{ profile: "codex", use: "own" }];
    await ensureAccountHome(app, "editor");
    await run(app.db, "insert into kv(key,value) values(?,?)", "agent_account:editor:codex", JSON.stringify({ state: "logged-in" }));
    saveAgentSpec(app, { name: "check-x", description: "核对", prompt: "核对", status: "active", space: "shop" }, "user");
    app.config.approvals.tools = ["run_agent"];
    app.config.approvals.waitSeconds = 0;
    const parent = await createRun(app, {
      kind: "agent", spaceId: "shop", title: "规则运行", userId: "owner",
      input: { rule: { id: "rule_x", name: "核对", runAs: ["editor"], runAsFor: "member" }, spec: "assistant", task: "核对" },
    });
    const ctx: ToolContext = { app, actor: "agent", userId: "owner", runId: parent.id, spaceId: "shop", spaces: ["shop", "personal"], tools: null };
    const children = () => all<{ id: string }>(app.db, "select id from runs where parent_id=?", parent.id);
    await setActing(app, parent.id, "editor", true);
    try {
      const held = await callTool(ctx, "run_agent", { name: "check-x", task: "查一下进度" });
      expect(held.isError, held.text).toBe(false);
      const mine = (await pending("editor")).find(a => a.runId === parent.id)!;
      expect(mine.answerers).toEqual(["editor"]);
      for (const by of ["owner", "lead"]) {
        expect((await pending(by)).some(a => a.id === mine.id)).toBe(false);
        await expect(answerAsk(app, mine.id, { by, approved: true })).rejects.toMatchObject({ status: 403 });
      }
      expect(await children()).toHaveLength(0);
      await answerAsk(app, mine.id, { by: "editor", approved: true });
    } finally { endActing(parent.id); }

    // 原规则已经退出代办，子任务仍归成员。
    const jobs = await children();
    expect(jobs).toHaveLength(1);
    const child = await getRun(app, jobs[0].id);
    expect(child.input.assistantScope).toMatchObject({ userId: "editor", readScope: ["shop"] });
    await __testHandlers.get("agent")!({ app, run: child, signal: new AbortController().signal, event() {}, output() {} });
    expect(backend).toHaveBeenCalledTimes(1);
    expect((await getRun(app, child.id)).ai?.account?.holder).toBe("editor");
    expect(await runSubjects(app, child.id)).toEqual({ beneficiaryId: "editor", identityId: "editor", payerId: "editor" });
    const received = async (id: string) => (await listNotifications(app, id, 30)).some(n => n.body.includes("样例核对已结束"));
    expect(await seqFilter(["owner", "lead", "editor"], received)).toEqual(["editor"]);
  } finally {
    backend.mockRestore();
    setSandboxSupportForTests(undefined);
    app.db.close();
  }
});
