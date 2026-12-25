import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentProfile } from "../../../src/core/config.ts";
import { createUser, personalSpaceId, updateUser } from "../../../src/core/users.ts";
import * as credentials from "../../../src/kernel/agent/credentials/credentials.ts";
import { selectedMemberAccount } from "../../../src/kernel/agent/accounts/accounts.ts";
import { recordRunAI, runAccount } from "../../../src/kernel/agent/accounts/run-account.ts";
import { planSpaceWork, recordIsolation } from "../../../src/kernel/agent/run/profiles.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { runSubjects } from "../../../src/kernel/identity/run-subjects.ts";
import { payerCandidates, spaceWorkPayer } from "../../../src/kernel/agent/accounts/space-payer.ts";
import { testApp } from "../../helpers.ts";

/** Who is logged in to what, and the owner's quota per backend: set by each test. */
const logins = new Set<string>();
const used = new Map<string, number>();
vi.mock("../../../src/kernel/agent/accounts/accounts.ts", async (load) => {
  const real = await load<typeof import("../../../src/kernel/agent/accounts/accounts.ts")>();
  return {
    ...real,
    accountEntryFor: (_app: unknown, p: AgentProfile) => p.keyRef || p.transport === "doubao" ? null : { id: p.id, name: p.name ?? p.id },
    loggedIn: (_app: unknown, userId: string, backend: string) => logins.has(`${userId}:${backend}`),
    memberAccountPlan: (_app: unknown, userId: string, p: AgentProfile) => logins.has(`${userId}:${p.id}`)
      ? { kind: "ready", profile: { ...p, home: `/members/${userId}` } } : { kind: "blocked", reason: "没登录" },
  };
});
vi.mock("../../../src/kernel/agent/accounts/quota.ts", async (load) => ({
  ...await load<typeof import("../../../src/kernel/agent/accounts/quota.ts")>(),
  quotaOf: (_app: unknown, p: AgentProfile) => used.has(p.id) ? { windows: [{ name: "7d", usedPercent: used.get(p.id)! }] } : null,
  quotaAvoid: () => null,
}));

const claude: AgentProfile = { id: "claude", name: "Claude", transport: "acp", command: "claude", args: [], env: {}, idleTimeoutMs: 600_000 };
const codex: AgentProfile = { id: "codex", name: "Codex", transport: "acp", command: "codex-acp", args: [], env: {}, idleTimeoutMs: 600_000 };
const key: AgentProfile = { id: "codex@ark", name: "方舟", transport: "acp", command: "codex", args: [], env: {}, idleTimeoutMs: 600_000, keyRef: "ark" };

async function setup() {
  const app = await testApp();
  const member = await createUser(app, { name: "小王", role: "member" });
  const space = personalSpaceId(member.id);
  return { app, member, space };
}

beforeEach(() => { logins.clear(); used.clear(); });

describe("background work in a member's personal space", () => {
  it("is done for that member only when it is background work of the owner's that reads nothing beyond their spaces", async () => {
    const { app, member, space } = await setup();
    expect(await spaceWorkPayer(app, { kind: "wiki-write", userId: "owner", spaceId: space }, [space])).toMatchObject({ userId: member.id, name: "小王" });
    expect(await spaceWorkPayer(app, { kind: "ask", userId: "owner", spaceId: space }, [space])).toBeNull();
    expect(await spaceWorkPayer(app, { kind: "wiki-write", userId: member.id, spaceId: space }, [space])).toBeNull();
    expect(await spaceWorkPayer(app, { kind: "wiki-write", userId: "owner", spaceId: "personal" }, ["personal"])).toBeNull();
    expect(await spaceWorkPayer(app, { kind: "wiki-write", userId: "owner", spaceId: space }, [space, "personal"])).toBeNull();
    expect(await spaceWorkPayer(app, { kind: "wiki-write", userId: "owner", spaceId: space }, null)).toBeNull();
    app.config.agents.members.spaceWork.own = false;
    expect(await spaceWorkPayer(app, { kind: "wiki-write", userId: "owner", spaceId: space }, [space])).toBeNull();
  });

  it("核对个人空间时检查空间成员的登录，保留运行发起人的身份，等待中权限变化就停止", async () => {
    const { app, member, space } = await setup();
    const work = (await planSpaceWork(app, { userId: "owner", role: "wiki-checker", spaceId: space, runId: null, task: "核对" }, "quality-audit", false))!;
    logins.add(`${member.id}:codex`);
    used.set("codex", 20);
    const [own, fallback] = (await payerCandidates(app, work.payer, [codex], work.named)).list;
    const start = (p: AgentProfile) => recordIsolation(app, null, "owner", p, work);
    await expect((() => start(own))()).resolves.not.toThrow();
    await expect((() => start(fallback))()).resolves.not.toThrow();
    const credential = { holder: member.id, requester: member.id, backend: codex.id, kind: "example" };
    const use = (holder: string, requester: string) => ({ ...own, [credentials.credentialUse]: { ...credential, holder, requester } });
    const valid = vi.spyOn(credentials, "mayUseCredential").mockResolvedValue(true);
    try {
      await expect((() => start(use(member.id, member.id)))()).resolves.not.toThrow();
      await expect(() => start(use("other", member.id))).rejects.toThrow(/凭据/);
      await expect(() => start(use(member.id, "other"))).rejects.toThrow(/凭据/);
      valid.mockResolvedValue(false);
      await expect(() => start(use(member.id, member.id))).rejects.toThrow(/凭据/);
    } finally { valid.mockRestore(); }
    await expect(() => recordIsolation(app, null, "owner", own)).rejects.toThrow();
    used.set("codex", 95);
    await expect(() => start(fallback)).rejects.toThrow(/不能再使用/);
    logins.clear();
    await expect(() => start(own)).rejects.toThrow(/登录已变化/);
    logins.add(`${member.id}:codex`);
    await updateUser(app, member.id, { disabled: true });
    await expect(() => start(own)).rejects.toThrow(/成员权限已变化/);
    await expect(() => start(fallback)).rejects.toThrow(/成员权限已变化/);
  });

  it("goes to the member's own logins first, then the owner's only where named or plentiful", async () => {
    const { app, member, space } = await setup();
    const payer = (await spaceWorkPayer(app, { kind: "distill", userId: "owner", spaceId: space }, [space]))!;
    logins.add(`${member.id}:codex`);
    used.set("claude", 95); used.set("codex", 20);
    let r = await payerCandidates(app, payer, [claude, codex, key], false);
    expect(r.list.map(p => [p.id, selectedMemberAccount(p)?.holder])).toEqual([["codex", member.id], ["codex", "owner"], ["codex@ark", "owner"]]);
    expect(r.note).toContain("用他自己的 Codex");
    expect(r.skipped.join()).toContain("Claude");
    expect(await runAccount(app, r.list[0], "owner")).toMatchObject({ holder: member.id, borrowed: true });
    const job = await createRun(app, { kind: "distill", spaceId: space, title: "核对", userId: "owner" });
    await recordRunAI(app, job.id, r.list[0], false);
    expect(await runSubjects(app, job.id)).toEqual({ beneficiaryId: "owner", identityId: "owner", payerId: member.id });
    await recordRunAI(app, job.id, key, false);
    expect((await runSubjects(app, job.id)).payerId).toBe(member.id);
    await recordRunAI(app, job.id, r.list[1], true);
    expect((await runSubjects(app, job.id)).payerId).toBe("owner");

    // Not logged in anywhere, the owner's quota unknown or high: only the backend nobody logs in to.
    logins.clear(); used.clear(); used.set("claude", 80);
    r = await payerCandidates(app, payer, [claude, codex, key], false);
    expect(r.list.map(p => p.id)).toEqual(["codex@ark"]);
    expect(r.note).toContain("没有能用的自己的账号");

    // The owner named the AI for this work: theirs is fine.
    r = await payerCandidates(app, payer, [claude, codex], true);
    expect(r.list.map(p => p.id)).toEqual(["claude", "codex"]);
    app.config.agents.members.spaceWork.ownerBelow = 90;
    expect((await payerCandidates(app, payer, [claude], false)).list.map(p => p.id)).toEqual(["claude"]);
  });

  it("does not hold back a backend that reports no quota: the owner's login takes it after the member's own", async () => {
    const { app, member, space } = await setup();
    const payer = (await spaceWorkPayer(app, { kind: "distill", userId: "owner", spaceId: space }, [space]))!;
    const traex: AgentProfile = { id: "traex", name: "TraeX", transport: "acp", command: "traex", args: [], env: {}, idleTimeoutMs: 600_000 };
    let r = await payerCandidates(app, payer, [codex, traex], false);
    expect(r.list.map(p => [p.id, selectedMemberAccount(p)?.holder])).toEqual([["traex", "owner"]]);
    expect(r.note).toContain("不报额度");
    logins.add(`${member.id}:traex`);
    r = await payerCandidates(app, payer, [codex, traex], false);
    expect(r.list.map(p => selectedMemberAccount(p)?.holder)).toEqual([member.id, "owner"]);
  });

  it("puts the member's own Doubao authorization on the run", async () => {
    const { app, payer } = await (async () => { const s = await setup(); return { app: s.app, payer: (await spaceWorkPayer(s.app, { kind: "note-review", userId: "owner", spaceId: s.space }, [s.space]))! }; })();
    const doubao: AgentProfile = { id: "doubao", name: "豆包 (OpenAPI)", transport: "doubao", command: "doubao-openapi", args: [], env: {}, idleTimeoutMs: 600_000 };
    // Without their authorization the owner's Doubao (no quota to read) still takes it, recorded as the owner's.
    const r = await payerCandidates(app, payer, [doubao], false);
    expect(r.list.map(p => [p.id, selectedMemberAccount(p)?.holder])).toEqual([["doubao", "owner"]]);
    expect(await runAccount(app, r.list[0], "owner")).toBeUndefined();
  });
});
