import { describe, expect, it } from "vitest";
import { accessLabel, checkPath, conformanceCounts, conformanceLine, conformanceParts, conformancePlans, defaultLabel, fmtBytes, fmtDuration, grantScope, splitGrants, type SandboxGrant, fullAccessNote, grantLinks, hiddenLabel, kindOptions, layerRows, sandboxBody, splitDefaults, tilde } from "../../../../web/src/modules/agent/lib/security/sandbox.ts";
import { commandSummary, draftOf, parseCommand } from "../../../../web/src/modules/agent/lib/security/protected-commands.ts";

const home = "/home/xiaowang";
const data = `${home}/.omem`;

describe("the owner's sandbox (web/src/lib/sandbox.ts)", () => {
  it("writes paths under the server's home directory with ~", () => {
    expect(tilde(`${home}/work/tools`, home)).toBe("~/work/tools");
    expect(tilde(home, home)).toBe("~");
    expect(tilde("/home/xiaowangzi/x", home)).toBe("/home/xiaowangzi/x");
    expect(tilde("/srv/x", null)).toBe("/srv/x");
  });
  it("names the example run's own folders and keeps the backends' state apart", () => {
    expect(defaultLabel(`${data}/runs/example/scratch`, data, home).text).toBe("这次运行的临时目录");
    expect(defaultLabel(`${data}/workspaces/example/1`, data, home).text).toBe("这次运行的工作目录");
    expect(defaultLabel(`${home}/.cache`, data, home)).toEqual({ text: "~/.cache" });
    const split = splitDefaults({
      writable: [`${home}/work/tools`],
      backends: [{ id: "codex", state: [`${home}/.codex`] }, { id: "doubao", state: [] }],
      defaults: { writable: [`${home}/.codex`, `${home}/.cache`, `${home}/work/tools`, "/tmp"], hidden: [data] },
    });
    expect(split.common).toEqual([`${home}/.cache`, "/tmp"]);
    expect(split.backends.map((b) => b.id)).toEqual(["codex"]);
  });
  it("checks a directory before it is sent and sends confirmAll only for 全部开", () => {
    expect(checkPath(" ~/work/tools/ ", [], home)).toEqual({ value: "~/work/tools" });
    expect(checkPath("work/tools", [], home)).toHaveProperty("error");
    expect(checkPath("", [], home)).toHaveProperty("error");
    expect(checkPath("~/work/tools", [`${home}/work/tools`], home)).toEqual({ error: "已经在清单里" });
    expect(checkPath("/x", Array.from({ length: 32 }, (_, i) => `/d${i}`), home)).toEqual({ error: "最多 32 个" });
    const s = { mode: "prefer" as const, writable: ["/a"], hidden: [], fullAccess: "per-role" as const };
    expect(sandboxBody(s, { writable: ["/a", "/b"] })).toEqual({ mode: "prefer", writable: ["/a", "/b"], hidden: [], fullAccess: "per-role" });
    expect(sandboxBody(s, { fullAccess: "all" })).toMatchObject({ fullAccess: "all", confirmAll: true });
    expect(sandboxBody({ ...s, fullAccess: "all" }, { mode: "off" })).toMatchObject({ mode: "off", confirmAll: true });
  });
  it("links what has 完全访问 on by itself to where it is changed", () => {
    expect(grantLinks(undefined)).toEqual([]);
    expect(grantLinks({ roles: [{ id: "assistant", name: "主助手" }], profiles: [{ id: "inspect", name: "inspect" }], rules: [{ id: "r1", name: "夜里整理" }] })).toEqual([
      { kind: "内置角色", id: "assistant", name: "assistant", title: "主助手", to: { path: "/agents", query: { role: "assistant" } } },
      { kind: "Agent 档案", id: "inspect", name: "inspect", title: "inspect", to: { path: "/agents", query: { name: "inspect" } } },
      { kind: "规则", id: "r1", name: "夜里整理", title: "夜里整理", to: { path: "/rules", query: { id: "r1" } } },
    ]);
  });
  it("says when 进了沙箱的都开 changes nothing", () => {
    expect(fullAccessNote({ mode: "off", fullAccess: "sandboxed", support: { ok: true } })).toContain("等于按角色");
    expect(fullAccessNote({ mode: "prefer", fullAccess: "sandboxed", support: { ok: false } })).toContain("这台");
    expect(fullAccessNote({ mode: "prefer", fullAccess: "sandboxed", support: { ok: true } })).toBe("");
    expect(fullAccessNote({ mode: "off", fullAccess: "per-role", support: { ok: true } })).toBe("");
  });

  it("names the default hidden entries and lists run kinds with saved unknown ones last", () => {
    expect(hiddenLabel(data, data)).toBe("omem 的数据目录");
    expect(hiddenLabel(`${home}/.config/acme-cli`, data)).toBe("插件命令的登录");
    const opts = kindOptions({ "thread-summary": "会话摘要", ask: "问答" }, ["ask", "new-kind"]);
    expect(opts.map((o) => o.value)).toEqual(["thread-summary", "ask", "new-kind"]);
    expect(opts[0]).toEqual({ value: "thread-summary", label: "会话摘要", hint: "thread-summary" });
    expect(opts[2]).toEqual({ value: "new-kind", label: "new-kind" });
    expect(kindOptions({ ask: "问答" }, ["toString"]).map((o) => o.value)).toEqual(["ask", "toString"]);
  });
  it("按服务登记顺序列出运行种类，保留已存的旧种类和自定义值，两个清单合并后去重", () => {
    const labels = { ask: "问答", review: "评审", external: "外部 Agent" };
    const saved = ["ask", "external", "old-kind", "old-kind", "toString"];
    const registered = ["ask", "req-split", "tab-plan", "custom", "ask", "toString", "__proto__"];
    expect(kindOptions(labels, saved, registered)).toEqual([
      { value: "ask", label: "问答", hint: "ask" },
      { value: "req-split", label: "拆需求点", hint: "req-split" },
      { value: "tab-plan", label: "整理标签页", hint: "tab-plan" },
      { value: "custom", label: "custom" },
      { value: "toString", label: "toString" },
      { value: "__proto__", label: "__proto__" },
      { value: "external", label: "外部 Agent", hint: "external" },
      { value: "old-kind", label: "old-kind" },
    ]);
    expect(kindOptions(labels, ["ask"], [])).toEqual([{ value: "ask", label: "问答", hint: "ask" }]);
    expect(kindOptions(labels, ["old-kind", "old-kind"]).map(o => o.value)).toEqual(["ask", "review", "external", "old-kind"]);
  });
  it("lists the HOME layers largest first, the owner as 你 and a member by name", () => {
    expect(fmtBytes(512)).toBe("512 B");
    expect(fmtBytes(1536)).toBe("1.5 KB");
    expect(fmtBytes(250 * 1024 * 1024)).toBe("250 MB");
    expect(layerRows([{ identity: "owner", sessions: 3, bytes: 2048 }, { identity: "u1", sessions: 1, bytes: 4 * 1024 * 1024 }, { identity: "u9", sessions: 1, bytes: 10 }], { u1: "小王" }))
      .toEqual([{ identity: "u1", name: "小王", sessions: "1 个会话", size: "4.0 MB" }, { identity: "owner", name: "你", sessions: "3 个会话", size: "2.0 KB" }, { identity: "u9", name: "u9", sessions: "1 个会话", size: "10 B" }]);
    expect(layerRows(undefined, {})).toEqual([]);
  });
});

describe("commands the owner registers (web/src/lib/protected-commands.ts)", () => {
  const sample = { name: "sample-cli", state: [".config/sample"], loginEnv: ["SAMPLE_TOKEN"] };
  it("turns the form into what the server takes: ~/ taken off, words split, duplicates dropped", () => {
    expect(parseCommand({ name: " sample-cli ", state: "~/.config/sample\n~/.config/sample/\n.sample", loginEnv: "SAMPLE_TOKEN，SAMPLE_TOKEN SAMPLE_API_KEY" }, []))
      .toEqual({ command: { name: "sample-cli", state: [".config/sample", ".sample"], loginEnv: ["SAMPLE_TOKEN", "SAMPLE_API_KEY"] } });
    expect(parseCommand(draftOf(sample), [])).toEqual({ command: sample });
    expect(draftOf()).toEqual({ name: "", state: "", loginEnv: "" });
  });
  it("refuses what the server would refuse, in words", () => {
    const err = (d: Partial<ReturnType<typeof draftOf>>, others = [] as typeof sample[]) => {
      const r = parseCommand({ ...draftOf(), name: "tool", ...d }, others);
      return "error" in r ? r.error : "";
    };
    expect(err({ name: "/usr/bin/tool" })).toMatch(/程序名/);
    expect(err({ name: "sample-cli" }, [sample])).toMatch(/已经登记/);
    expect(err({ state: "/etc/tool" })).toMatch(/主目录下/);
    expect(err({ state: "~/../x" })).toMatch(/主目录下/);
    expect(err({ state: "~" })).toMatch(/主目录下/);
    expect(err({ loginEnv: "TOOL-TOKEN" })).toMatch(/只写名字/);
    expect(err({ loginEnv: "OMEM_TOKEN" })).toMatch(/omem 自己/);
  });
  it("says where a command's login lives", () => {
    expect(commandSummary(sample)).toBe("登录目录 ~/.config/sample · 变量 SAMPLE_TOKEN");
    expect(commandSummary({ name: "x", state: [], loginEnv: [] })).toMatch(/执行器/);
  });
});

describe("mount grants and the conformance matrix (web/src/lib/sandbox.ts)", () => {
  const grant = (id: string, extra: Partial<SandboxGrant> = {}): SandboxGrant => ({ id, scopeKind: "user", scopeId: "owner", path: "/srv/data", access: "ro", by: "owner",
    askId: null, runId: null, reason: "", createdAt: "2026-12-01T00:00:00.000Z", revokedAt: null, hits: 0, lastHitAt: null, ...extra });
  it("says whose runs get the folder, by names the page knows", () => {
    const users = { xiaolin: "小林" }, spaces = { shop: "示例商城" };
    expect(grantScope({ scopeKind: "user", scopeId: "owner" }, users, spaces)).toBe("你的运行");
    expect(grantScope({ scopeKind: "user", scopeId: "xiaolin" }, users, spaces)).toBe("小林的运行");
    expect(grantScope({ scopeKind: "user", scopeId: "u_gone" }, users, spaces)).toBe("u_gone的运行");
    expect(grantScope({ scopeKind: "space", scopeId: "shop" }, users, spaces)).toBe("空间「示例商城」的运行");
    expect(grantScope({ scopeKind: "all", scopeId: null }, users, spaces)).toBe("所有运行");
    expect(accessLabel("rw")).toBe("读写");
  });
  it("keeps active grants apart from revoked ones, the latest revoked first", () => {
    const { active, revoked } = splitGrants([grant("a"), grant("b", { revokedAt: "2026-12-02T00:00:00.000Z" }), grant("c", { revokedAt: "2026-12-05T00:00:00.000Z" }), grant("d")]);
    expect(active.map((g) => g.id)).toEqual(["a", "d"]);
    expect(revoked.map((g) => g.id)).toEqual(["c", "b"]);
  });
  it("counts the checks and puts failing plans and checks first", () => {
    const report = { plans: [
      { id: "own-rw", name: "本人沙箱 · 可写工作目录", status: "done" as const, checks: [{ id: "cwd-write", status: "ok" as const }, { id: "runtime", status: "skipped" as const }] },
      { id: "account", name: "成员账号沙箱", status: "done" as const, checks: [{ id: "cwd-write", status: "ok" as const }, { id: "runtime", status: "skipped" as const }, { id: "login-hidden", status: "fail" as const, reason: "读到了 ~/.ssh" }] },
      { id: "backend:x", name: "后端 X 的计划", status: "unavailable" as const, reason: "这台没装", checks: [] },
      { id: "executor", name: "命令执行器", status: "error" as const, reason: "超时", checks: [] },
    ] };
    expect(conformanceCounts(report)).toEqual({ ok: 2, fail: 1, skipped: 2, error: 1, unavailable: 1 });
    expect(conformanceLine(report)).toBe("通过 2 · 失败 1 · 跳过 2 · 没跑完的计划 1 · 这台没有的计划 1");
    const plans = conformancePlans(report);
    expect(plans.map((p) => [p.id, p.trouble, p.failed])).toEqual([["account", true, 1], ["executor", true, 0], ["own-rw", false, 0], ["backend:x", false, 0]]);
    expect(plans[0]!.checks.map((c) => c.id)).toEqual(["login-hidden", "cwd-write", "runtime"]);
    expect(conformanceParts(report).filter((p) => p.bad).map((p) => p.text)).toEqual(["失败 1", "没跑完的计划 1"]);
    expect(conformanceLine({ plans: [] })).toBe("通过 0 · 失败 0 · 跳过 0");
    expect(conformanceParts({ plans: [] }).some((p) => p.bad)).toBe(false);
  });
  it("writes durations in the units people read", () => {
    expect(fmtDuration(850)).toBe("850 毫秒");
    expect(fmtDuration(48_200)).toBe("48 秒");
    expect(fmtDuration(112_000)).toBe("1 分 52 秒");
    expect(fmtDuration(120_000)).toBe("2 分");
  });
});
