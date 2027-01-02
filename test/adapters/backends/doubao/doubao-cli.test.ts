import { seqEach } from "../../../../src/core/seq.ts";
import { readFileSync, writeFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as doubao from "../../../../src/adapters/backends/doubao/doubao.ts";
import { DOUBAO_STDIN_SHELL, doubaoAcpNote, deleteDoubaoCliSession, doubaoAcpSessionId, localConversationOf, doubaoCommand, doubaoCwdOptionFromHelp, doubaoFeatures, doubaoFeaturesFromHelp, modelList, probeDoubaoCli, runDoubaoCli, withoutRunToken } from "../../../../src/adapters/backends/doubao/doubao-cli.ts";
import { agentProfileSchema, type AgentProfile } from "../../../../src/core/config.ts";
import { agentRunError, type AgentEvent } from "../../../../src/kernel/agent/types.ts";
import { doubaoToolNames, runBackend } from "../../../../src/kernel/agent/run/dispatch.ts";
import { saveDoubaoToken, setDoubaoFetchForTests } from "../../../../src/adapters/backends/doubao/doubao.ts";
import { saveLarkSecret } from "../../../../src/adapters/channels/lark/lark-setup.ts";
import { testApp, testLarkConfig } from "../../../helpers.ts";
import { all, dbLater } from "../../../../src/core/db.ts";
import { backendLabel } from "../../../../src/kernel/agent/ai/model-names.ts";
import { saveProbe } from "../../../../src/loops/improve/probe.ts";
import { askModel } from "../../../../src/kernel/agent/backends/oneshot.ts";
import { backendCapabilities } from "../../../../src/kernel/agent/backends/capabilities.ts";
import * as acp from "../../../../src/kernel/agent/acp/acp.ts";
import { threadTurn } from "../../../../src/kernel/agent/session/sessions.ts";
import { addMessage, createThread, threadMessages } from "../../../../src/kernel/agent/session/threads.ts";
import { addRunEvent, createRun, runEvents } from "../../../../src/kernel/agent/run/runs.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { prepareRun, runRole } from "../../../../src/kernel/agent/run/runner.ts";
import { ownRun } from "../../../../src/kernel/agent/run/own-run.ts";
import { sandboxSupport, setSandboxSupportForTests } from "../../../../src/kernel/agent/sandbox/sandbox.ts";
import { issueToolToken, revokeToolToken } from "../../../../src/agents/tools.ts";
import { agentToolEnv } from "../../../../src/agents/tool-cli.ts";
import { startServer } from "../../../../src/app/http/server.ts";

const fake: AgentProfile = { id: "doubao-cli", transport: "doubao-cli", command: process.execPath, args: [resolve("test/fake-doubao-cli.ts")], env: {}, idleTimeoutMs: 60_000 };

describe("doubao cli", () => {
  beforeEach(() => {
    // These fake CLI processes must not inherit the coding agent's real connection.
    for (const name of ["OMEM_TOKEN", "OMEM_RUN_TICKET", "OMEM_URL"]) vi.stubEnv(name, "");
  });
  afterEach(() => vi.unstubAllEnvs());
  it("binds concurrent turns to their own tools even when the daemon passes an old token and URL", async () => {
    const app = await testApp();
    const server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
    const address = server.server.address() as { port: number };
    app.baseUrl = `http://127.0.0.1:${address.port}`;
    const temp = mkdtempSync(join(tmpdir(), "doubao-tools-'$-"));
    const log = join(temp, "paths.log");
    const tokens: string[] = [];
    for (const name of ["TMPDIR", "TMP", "TEMP"]) vi.stubEnv(name, temp);
    try {
      const results = await Promise.all(["one", "two"].map(async id => {
        await createSpace(app, { id, name: `项目 ${id}` });
        const token = issueToolToken({ userId: "owner", runId: null, spaceId: id, spaces: [id], tools: new Set(["list_spaces"]), actor: "agent" });
        tokens.push(token);
        return runDoubaoCli({ ...fake, env: { FAKE_STALE_TOOLS: "1", FAKE_TOOL_PATHS: log } }, {
          cwd: app.home, prompt: "列出本轮空间", mcp: { url: "", baseUrl: app.baseUrl!, token, stdio: { command: "", args: [] }, env: agentToolEnv(app.home, app.baseUrl!, token) },
        }, () => {});
      }));
      expect(results[0].text).toContain("项目 one"); expect(results[0].text).not.toContain("项目 two");
      expect(results[1].text).toContain("项目 two"); expect(results[1].text).not.toContain("项目 one");
      const commands = readFileSync(log, "utf8").trim().split("\n");
      expect(new Set(commands).size).toBe(2);
      expect(readdirSync(join(temp, "omem-doubao"))).toEqual([]);
      for (const token of tokens) expect(commands.join("\n")).not.toContain(token);
      await expect(runDoubaoCli({ ...fake, command: join(temp, "missing") }, { cwd: app.home, prompt: "fail",
        mcp: { url: "", baseUrl: app.baseUrl!, token: tokens[0], stdio: { command: "", args: [] } } }, () => {})).rejects.toThrow();
      expect(readdirSync(join(temp, "omem-doubao"))).toEqual([]);
    } finally {
      vi.unstubAllEnvs(); await seqEach(tokens, revokeToolToken);
      await server.close(); app.db.close();
      rmSync(app.home, { recursive: true, force: true }); rmSync(temp, { recursive: true, force: true });
    }
  });
  it.each([
    ["  -C <目录> 设置工作区\n 必须放在 -p 之前", "-C"],
    ["  --cwd <DIRECTORY> Working directory", "--cwd"],
    ["  --directory=<path> Working directory", "--directory"],
    ["Usage: tool -C example\n  -p <prompt> Run", null],
  ] as const)("从帮助认出目录参数 %s", (help, flag) => {
    expect(doubaoCwdOptionFromHelp(help)).toBe(flag);
    const args=doubaoCommand(fake,{cwd:"workspace",prompt:"",resumeSessionId:"existing"},"hi",flag).args;
    expect(args).toEqual([...fake.args,...flag?[flag,"workspace"]:[],"--resume","existing","-p","hi","--permission-mode","ask_risky"]);
  });
  it.each(["  -C <dir> 工作目录", "  --cwd <dir> 工作目录", "  -p <prompt> Run"])("假帮助缓存且运行保持进程cwd：%s",async help => {
    const cwd=mkdtempSync(join(tmpdir(),"doubao-cwd-")), log=join(cwd,"help.log");
    vi.stubEnv("FAKE_CWD_HELP",help);vi.stubEnv("FAKE_HELP_LOG",log);vi.stubEnv("FAKE_DIRECTORY","1");
    const profile={...fake,args:[...fake.args,"--fixture",help]};
    try {
      const selected=doubaoFeatures(profile).cwdOption;
      expect(doubaoFeatures(profile).cwdOption).toBe(selected);
      const result=await runDoubaoCli(profile,{cwd,prompt:"fixture"},()=>{});
      expect(JSON.parse(result.text)).toEqual({cwd,...selected?{directory:cwd}:{}});
      expect(readFileSync(log,"utf8")).toBe("help\n");
    } finally {vi.unstubAllEnvs();rmSync(cwd,{recursive:true,force:true});}
  });

  it("从帮助认出 ACP 和删除会话（旧版没有这两项）", () => {
    const now = "用法：doubao [选项]\n      doubao acp serve [--model <模型>]\n      doubao model list [输出选项]\n      doubao delete <会话ID> [--yes]\n通用选项：\n  -C <目录>                  设置工作区";
    expect(doubaoFeaturesFromHelp(now)).toEqual({ cwdOption: "-C", acp: true, delete: true, modelList: true });
    expect(doubaoFeaturesFromHelp("用法：doubao -p <提示词>\n  -C <目录>  工作区")).toEqual({ cwdOption: "-C", acp: false, delete: false, modelList: false });
    expect(doubaoAcpSessionId("38456421390398210")).toBe("conversation-38456421390398210");
    expect(doubaoAcpSessionId("a4191a4d-c10a-4417-b0a9-3a6dfd8330fb")).toBe("a4191a4d-c10a-4417-b0a9-3a6dfd8330fb");
  });
  it("新版的 ACP 后端经 MCP 用 omem 工具，旧版仍走终端", async () => {
    vi.stubEnv("FAKE_CWD_HELP", "  doubao acp serve\n  doubao delete <会话ID> [--yes]\n  -C <dir> 工作目录");
    try {
      const profile = { ...fake, args: [...fake.args, "--fixture", "acp"] };
      expect((await backendCapabilities(profile)).omemAccess).toBe("mcp");
      expect((await backendCapabilities(fake)).omemAccess).toBe("shell-bridge");
    } finally { vi.unstubAllEnvs(); }
  });
  it.skipIf(!sandboxSupport().ok)("恢复旧会话时预查分页和重试共用连接，清理时查找、列表和删除也用本轮沙箱", async () => {
    const app = await testApp();
    const cwd = mkdtempSync(join(tmpdir(), "resume-cli-"));
    const log = join(cwd, "calls");
    const script = `import { appendFileSync, existsSync, fstatSync } from "node:fs";
      import { createInterface } from "node:readline";
      if (process.argv.includes("--help")) { console.log("  doubao acp serve"); process.exit(0); }
      const record = method => appendFileSync(process.env.LOG, method + (existsSync(process.env.PRIVATE) ? " host" : "") + (process.env.OMEM_TOKEN ? " token" : "") + "\\n");
      const title = "测试会话", updatedAt = "2026-01-01T00:00:00.000Z";
      if (process.argv.includes("--list") || process.argv.includes("delete")) {
        if (!fstatSync(0).isFile()) process.exit(2);
        record(process.argv.includes("--list") ? "--list" : process.argv.slice(-3).join(" "));
        console.log(JSON.stringify({ result: { sessions: [{ session_id: "42", title, updated_at: updatedAt, cwd: process.cwd() }] } }));
        process.exit(0);
      }
      let busy = true;
      for await (const line of createInterface({ input: process.stdin })) {
        const { method, id, params } = JSON.parse(line);
        if (id === undefined) continue;
        record(method);
        let result = {};
        if (method === "initialize") result = { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { list: {}, resume: {} } } };
        if (method === "session/list" && process.env.CLEANUP) {
          result = { sessions: [{ sessionId: "opaque-42", title, updatedAt, cwd: process.cwd() }] };
        } else if (method === "session/list") {
          if (busy) { busy = false; console.log(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32603, message: "service_unavailable: retry" } })); continue; }
          result = params.cwd ? { sessions: [] } : params.cursor ? { sessions: [{ sessionId: "conversation-42", cwd: process.cwd() }] } : { sessions: [], nextCursor: "next" };
        }
        if (method === "session/prompt") result = { stopReason: "end_turn" };
        console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
      }`;
    const profile = { ...fake, id: "resume", args: ["--input-type=module", "-e", script, "--"], env: { LOG: log, PRIVATE: join(app.home, "private") } };
    try {
      writeFileSync(profile.env.PRIVATE, "fixture");
      app.config.agents.ownSandbox = { mode: "require", hidden: [], writable: [] };
      const { box } = await ownRun(app, profile, cwd, false);
      expect(box).toBeDefined();
      const r = await runBackend(app, profile, { cwd, ownSandbox: box, prompt: "继续", resumeSessionId: "42", persistSession: true }, () => {});
      expect(r.sessionId).toBe("conversation-42");
      vi.stubEnv("XDG_DATA_HOME", join(cwd, "data"));
      const cleanup = { ...profile, env: { ...profile.env, CLEANUP: "1", OMEM_TOKEN: "fixture" } };
      await deleteDoubaoCliSession(cleanup, "opaque-42", cwd, undefined, { app, ownSandbox: box });
      const broken = Object.defineProperty({ ...box! }, "dataView", { enumerable: true, get() { throw new Error("沙箱准备失败"); } });
      await expect(deleteDoubaoCliSession(cleanup, "42", cwd, undefined, { app, ownSandbox: broken })).rejects.toThrow("沙箱准备失败");
      expect(readFileSync(log, "utf8").trim().split("\n")).toEqual([
        "initialize", "session/list", "session/list", "session/list", "session/list", "session/resume", "session/prompt",
        "initialize", "session/list", "--list", "delete 42 --yes",
      ]);
    } finally { app.db.close(); rmSync(cwd, { recursive: true, force: true }); }
  }, 20_000);
  it("豆包进程的环境里不带本轮的 omem 令牌：它的终端在共用的后台服务里跑", () => {
    expect(withoutRunToken({ OMEM_URL: "http://127.0.0.1:1", OMEM_TOKEN: "t", PATH: "/bin" })).toEqual({ OMEM_URL: "http://127.0.0.1:1", PATH: "/bin" });
    expect(withoutRunToken(undefined)).toBeUndefined();
    const env = { PATH: "/bin" };
    expect(withoutRunToken(env)).toBe(env);
    expect(doubaoAcpNote()).toContain("omem tool");
  });
  it("给豆包的说明列出这一轮的工具名，不让它按 omem 去搜", () => {
    const few = doubaoAcpNote(["read_source", "plan_review", "read_source"]);
    expect(few).toContain("read_source、plan_review。");
    expect(few).toContain("没有 omem_help 和 omem_call");
    expect(few).not.toContain("名字以 omem_ 开头");
    const many = doubaoAcpNote(["search", "omem_help", "omem_call"]);
    expect(many).not.toContain("没有 omem_help");
  });
  it("说明里的工具名就是这一轮 MCP 列出的那些", async () => {
    const app = await testApp();
    const token = issueToolToken({ userId: "owner", runId: null, spaceId: "personal", spaces: null, tools: new Set(["read_source", "search"]), actor: "agent" });
    const names = await doubaoToolNames(app, { mcp: { url: "", baseUrl: "", token, stdio: { command: "", args: [] } } });
    expect(names).toEqual(expect.arrayContaining(["read_source", "search"]));
    expect(names).not.toContain("omem_help");
    expect(await doubaoToolNames(app, {})).toEqual([]);
    app.db.close();
  });
  it("model list --json 给出模型名和各自的思考强度", () => {
    const out = '[cli-chat] {"level":"info"}\n{"type":"result","result":{"type":"model_list","models":[{"id":"9","name":"Auto","efforts":["low","high"]},{"id":"5","name":"Doubao 2.1 Pro","efforts":[],"default_effort":"high"}]}}';
    expect(modelList(out)).toEqual({ models: ["Auto", "Doubao 2.1 Pro"], effortsByModel: { Auto: ["low", "high"], "Doubao 2.1 Pro": [] },
      entries: [{ id: "9", name: "Auto", efforts: ["low", "high"] }, { id: "5", name: "Doubao 2.1 Pro", efforts: [], defaultEffort: "high" }] });
    expect(modelList("Error: unknown command")).toBeNull();
  });
  it("用 doubao delete 删除会话编号，已经不存在的算删掉了", async () => {
    const dir = mkdtempSync(join(tmpdir(), "doubao-delete-")), log = join(dir, "delete.log");
    vi.stubEnv("FAKE_DELETE_LOG", log);
    try {
      await deleteDoubaoCliSession(fake, "conversation-42", dir);
      await deleteDoubaoCliSession(fake, "404", dir);
      await expect(deleteDoubaoCliSession(fake, "500", dir)).rejects.toThrow(/删除会话失败/);
      expect(readFileSync(log, "utf8")).toBe("42\n404\n500\n");
    } finally { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("ACP 会话按豆包本地记下的会话编号删除，记录里没有就当认不出", async () => {
    const dir = mkdtempSync(join(tmpdir(), "doubao-local-")), log = join(dir, "delete.log");
    const login = join(dir, "data", "doubao_cli", "doubao-cli-pc-login", "1");
    mkdirSync(login, { recursive: true });
    writeFileSync(join(login, "db_storage.json"), JSON.stringify({ version: 1, values: {
      "acp:session:aaaa-1": JSON.stringify({ id: "aaaa-1", cwd: dir, conversationId: "77" }),
      // What CLI 2.38.2 actually writes: the record's JSON text, encoded again.
      "acp:session:bbbb-2": JSON.stringify(JSON.stringify({ id: "bbbb-2", cwd: dir, conversationId: "78" })),
      "acp:session:bad": JSON.stringify({ id: "bad", conversationId: "x; rm" }),
    } }));
    vi.stubEnv("FAKE_DELETE_LOG", log);
    vi.stubEnv("XDG_DATA_HOME", join(dir, "data"));
    try {
      expect(localConversationOf(fake, "aaaa-1")).toBe("77");
      expect(localConversationOf(fake, "bbbb-2")).toBe("78");
      expect(localConversationOf(fake, "bad")).toBeNull();
      expect(localConversationOf(fake, "missing")).toBeNull();
      expect(localConversationOf(fake, "aaaa-1", join(dir, "nobody"))).toBeNull();
      await deleteDoubaoCliSession(fake, "aaaa-1", dir);
      expect(readFileSync(log, "utf8")).toBe("77\n");
    } finally { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("passes model, effort, a permission mode by whether it may write, and the working directory", () => {
    const p = { ...fake, command: "doubao", args: [], model: "Auto", effort: "low" };
    expect(doubaoCommand(p, { cwd: "/w", prompt: "" }, "hi", "-C").args).toEqual(["-C", "/w", "-p", "hi", "--model", "Auto", "--effort", "low", "--permission-mode", "ask_risky"]);
    expect(doubaoCommand(p, { cwd: "/w", prompt: "", doubaoPermission: "always_allow", resumeSessionId: "9" }, "hi").args.slice(0, 2)).toEqual(["--resume", "9"]);
    expect(doubaoCommand(p, { cwd: "/w", prompt: "", doubaoPermission: "always_allow" }, "hi").args).toContain("always_allow");
  });

  it("keeps risky approval for unboxed guest turns in every global mode", async () => {
    const app = await testApp();
    app.baseUrl = "http://127.0.0.1:1";
    setSandboxSupportForTests({ ok: false, reason: "fixture unavailable" });
    try {
      for (const sandbox of ["off", "prefer"] as const) for (const mode of ["per-role", "sandboxed", "all"] as const) {
        app.config.agents.ownSandbox.mode = sandbox;
        app.config.agents.fullAccess = mode;
        for (const role of ["guest", "assistant"] as const) {
          const prep = await prepareRun(app, { actor: { role }, guestTurn: true, fullAccess: true,
            spaceId: "personal", runId: null, profile: fake });
          try {
            expect(prep.isolation.box).toBeUndefined();
            expect(prep.fullAccess).toBe(true);
            expect(doubaoCommand(fake, { app, cwd: prep.cwd, prompt: "", doubaoPermission: prep.doubaoPermission, fullAccess: prep.fullAccess }, "hi").args).toContain("ask_risky");
          } finally { await revokeToolToken(prep.token); }
        }
      }
    } finally { setSandboxSupportForTests(undefined); app.db.close(); rmSync(app.home, { recursive: true, force: true }); }
  });

  it.skipIf(process.platform !== "linux")("forces Doubao mode only in the prepared sandbox and preserves other backends' write permission", async () => {
    const app = await testApp();
    const home = mkdtempSync(join(tmpdir(), "doubao-mode-"));
    vi.stubEnv("HOME", home);
    vi.stubEnv("XDG_DATA_HOME", join(home, ".local/share"));
    app.baseUrl = "http://127.0.0.1:1";
    app.config.agents.ownSandbox.mode = "require";
    setSandboxSupportForTests({ ok: true, bwrap: "/bin/echo" });
    try {
      for (const mode of ["per-role", "sandboxed", "all"] as const) {
        app.config.agents.fullAccess = mode;
        for (const transport of ["doubao-cli", "acp", "codex-cli", "claude-cli"] as const) {
          const profile = agentProfileSchema.parse({ id: "fixture", transport, command: process.execPath });
          const prep = await prepareRun(app, { actor: { role: "guest" }, spaceId: "personal", runId: null, fullAccess: true, profile });
          try {
            expect(prep.isolation.box).toBeDefined();
            expect(prep.fullAccess).toBe(true);
            expect(prep.acpWritable).toBe(false);
            expect(prep.allowWrites).toBe(false);
            if (transport === "doubao-cli") expect(doubaoCommand(profile, { cwd: prep.cwd, prompt: "", doubaoPermission: prep.doubaoPermission }, "hi").args)
              .toContain(mode === "sandboxed" ? "always_allow" : "ask_risky");
          } finally { await revokeToolToken(prep.token); }
        }
      }
    } finally {
      vi.unstubAllEnvs(); setSandboxSupportForTests(undefined); app.db.close();
      rmSync(app.home, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true });
    }
  });

  it.skipIf(!sandboxSupport().ok)("applies prepared approval to guest replies and tool-free one-shot judgements", async () => {
    const app = await testApp();
    const home = mkdtempSync(join(tmpdir(), "approval-home-"));
    vi.stubEnv("HOME", home);
    app.baseUrl = "http://127.0.0.1:1";
    const profile = { ...fake, env: { FAKE_PERMISSION: "1" } };
    // askModel can try a second backend. Both candidates run the fixture.
    app.config.agents.profiles = [profile, { ...profile, id: "codex" }];
    app.config.agents.default = profile.id;
    try {
      app.config.agents.ownSandbox.mode = "prefer";
      for (const [support, mode, expected] of [
        [true, "sandboxed", "always_allow"], [false, "sandboxed", "ask_risky"],
        [true, "all", "ask_risky"], [true, "per-role", "ask_risky"],
      ] as const) {
        setSandboxSupportForTests(support ? undefined : { ok: false, reason: "fixture" });
        app.config.agents.fullAccess = mode;
        const answer = await askModel(app, "判断", { task: "judge", userId: "owner" });
        expect(JSON.parse(answer!)).toMatchObject({ reason: expected });
        const events: string[] = [];
        const r = await runRole(app, { role: "guest", fullAccess: true, spaceId: "personal",
          task: "回答访客", runId: null, profileId: profile.id, onEvent: e => { if (e.type === "status") events.push(e.text); } });
        const permission = JSON.parse(r.text).reason;
        expect(permission).toBe(expected);
        expect(events.filter(text => text.startsWith("使用 AI："))).toEqual([
          expect.stringMatching(permission === "always_allow" ? / · 完全访问$/ : / · 风险审批$/),
        ]);
      }
    } finally {
      setSandboxSupportForTests(undefined); vi.unstubAllEnvs(); app.db.close();
      rmSync(app.home, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true });
    }
  }, 30000);

  it.each(["direct", "fallback"])("records the launched approval once for a guest answered by the assistant (%s)", async route => {
    const app = await testApp();
    app.baseUrl = "http://127.0.0.1:1";
    testLarkConfig(app).guests.fullAccess = true;
    app.config.agents.fullAccess = "sandboxed";
    const cli = { ...fake, env: { FAKE_PERMISSION: "1" } };
    const primary = { ...fake, id: "busy", transport: "acp" as const };
    app.config.agents.profiles = [primary, cli];
    app.config.agents.default = route === "fallback" ? primary.id : cli.id;
    app.config.agents.fallback = [{ profile: cli.id }];
    const busy = vi.spyOn(acp, "openAcp").mockRejectedValue(agentRunError("排队超时", "queue", true));
    try {
      const thread = await createThread(app, { userId: "owner", channel: "lark", spaceId: "personal", settings: { profile: app.config.agents.default } });
      await addMessage(app, thread.id, "user", "查看材料", null, { asker: "访客" });
      const run = await createRun(app, { userId: "owner", kind: "ask", title: "群内代答", input: { conversationId: thread.id } });
      const result = await threadTurn({ app, run, signal: new AbortController().signal, output() {},
        event: (type, data) => dbLater(() => addRunEvent(app, run.id, type, data)) }, thread.id, await threadMessages(app, thread.id), "owner");
      expect(busy).toHaveBeenCalledTimes(route === "fallback" ? 1 : 0);
      expect(result.profileId).toBe(cli.id);
      expect(JSON.parse(result.text).reason).toBe("ask_risky");
      const status = (await runEvents(app, run.id)).filter(e => e.type === "status").map(e => (e.data as { text: string }).text);
      expect(status.filter(s => s.startsWith("使用 AI："))).toEqual([`使用 AI：${backendLabel(cli.id)} · 默认模型 · 默认强度 · 风险审批`]);
    } finally {
      busy.mockRestore(); app.db.close(); rmSync(app.home, { recursive: true, force: true });
    }
  });

  it("runs a turn: the prompt reaches it, the session comes from stderr, the run token stays out of its env", async () => {
    // A live service may also have prompt files in the system temp directory.
    const temp = mkdtempSync(join(tmpdir(), "omem-doubao-test-"));
    for (const name of ["TMPDIR", "TMP", "TEMP"]) vi.stubEnv(name, temp);
    try {
      const events: AgentEvent[] = [];
      const prompt = "多行\n提示 \"带引号\" %PATH% " + "长".repeat(7000);
      const r = await runDoubaoCli({ ...fake, model: "Auto" }, { cwd: process.cwd(), prompt, mcp: { url: "", baseUrl: "", token: "", stdio: { command: "", args: [] }, env: { OMEM_TOKEN: "tok" } } }, (e) => events.push(e));
      expect(r.text.startsWith(`echo:${prompt} model=Auto`)).toBe(true);
      // The run token stays out of the process: its shells run in the shared service (withoutRunToken).
      expect(r.text.endsWith("env=")).toBe(true);
      expect(r.sessionId).toBe("s-1");
      expect(events.some((e) => e.type === "session" && e.sessionId === "s-1" && !e.resumed)).toBe(true);
      // The prompt file is gone after the turn.
      const dir = join(tmpdir(), "omem-doubao");
      if (existsSync(dir)) expect(readdirSync(dir)).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
      rmSync(temp, { recursive: true, force: true });
    }
  });

  it.each(["只回复两个字：收到", "只回复两个字：收到" + "\n".repeat(7000)])("uses readable empty stdin for inline and file prompts (%#)", async prompt => {
    const temp = mkdtempSync(join(tmpdir(), "doubao-stdin-test-"));
    for (const name of ["TMPDIR", "TMP", "TEMP"]) vi.stubEnv(name, temp);
    try {
      const result = await runDoubaoCli(fake, { cwd: temp, prompt, env: { OMEM_TOKEN: "fixture" } }, () => {});
      expect(result.text).toBe(`echo:${prompt} model= effort= env=`);
      expect(result.sessionId).toBe("s-1");
      expect(readdirSync(join(temp, "omem-doubao"))).toEqual([]);
      expect(await probeDoubaoCli(fake)).toEqual({ models: ["Auto", "Pro 1"], effortsByModel: { Auto: ["low", "medium", "high"], "Pro 1": ["low", "medium", "high", "xhigh", "max"] } });
      expect(readdirSync(join(temp, "omem-doubao"))).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
      rmSync(temp, { recursive: true, force: true });
    }
  });

  it("continues a session and reports a failed turn with the CLI's message", async () => {
    const r = await runDoubaoCli(fake, { cwd: process.cwd(), prompt: "again", resumeSessionId: "s-7" }, () => {});
    expect(r.sessionId).toBe("s-7");
    await expect(runDoubaoCli(fake, { cwd: process.cwd(), prompt: "fail" }, () => {})).rejects.toThrow("无法启动主任务");
  });

  it("uses the probed spelling for a configured model when dispatching new and resumed turns", async () => {
    const app = await testApp();
    await saveProbe(app, fake.id, { at: new Date().toISOString(), agent: "fake", models: ["Auto", "Pro 1"], efforts: [] });
    const profile = { ...fake, model: "pro-1", effort: "high" };
    for (const resumeSessionId of [undefined, "s-7"]) {
      const result = await runBackend(app, profile, { cwd: process.cwd(), prompt: "hello", persistSession: true, resumeSessionId }, () => {});
      expect(result.text).toContain("model=Pro 1 effort=high");
      expect(result.sessionId).toBe(resumeSessionId ?? "s-1");
    }
    expect(profile.model).toBe("pro-1");
    // An unrelated or undetected name still reaches the CLI and reports its original error.
    await expect(runBackend(app, { ...fake, model: "Unknown" }, { cwd: process.cwd(), prompt: "hello" }, () => {})).rejects.toThrow("Unsupported --model value");
    await expect(runBackend(await testApp(), profile, { cwd: process.cwd(), prompt: "hello" }, () => {})).rejects.toThrow("Unsupported --model value");
  });

  it("deletes a one-off turn's conversation through the OpenAPI, and keeps a thread's", async () => {
    const app = await testApp();
    saveLarkSecret(app.home, { appId: "cli_bot", appSecret: "s" });
    testLarkConfig(app).appId = "cli_bot";
    saveDoubaoToken(app.home, { appId: "cli_bot", accessToken: "u-1", expiresAt: new Date(Date.now() + 3600_000).toISOString(), savedAt: "" });
    const deleted: string[] = [];
    setDoubaoFetchForTests(async (input, init) => {
      if (init?.method === "DELETE") deleted.push(String(input).split("/v1/sessions/")[1]);
      return new Response(JSON.stringify({ code: 0, msg: "success", data: {} }));
    });
    try {
      await runBackend(app, fake, { cwd: process.cwd(), prompt: "one-off" }, () => {});
      expect(deleted).toEqual(["s-1"]);
      await runBackend(app, fake, { cwd: process.cwd(), prompt: "thread", persistSession: true }, () => {});
      await runBackend(app, fake, { cwd: process.cwd(), prompt: "again", resumeSessionId: "s-7" }, () => {});
      expect(deleted).toEqual(["s-1"]);
      expect(await all(app.db, "select * from session_cleanup where ready >= 0")).toEqual([]);
      // A failed turn's conversation goes too.
      await expect(runBackend(app, fake, { cwd: process.cwd(), prompt: "fail-after-session" }, () => {})).rejects.toThrow();
      expect(deleted).toEqual(["s-1", "s-1"]);
    } finally {
      setDoubaoFetchForTests(null);
    }
  });

  it("without the OpenAPI on this machine, retains cleanup until the creator authorizes", async () => {
    const app = await testApp();
    const events: AgentEvent[] = [];
    const apps = vi.spyOn(doubao, "doubaoApps").mockResolvedValue([]);
    try {
      await runBackend(app, fake, { cwd: process.cwd(), prompt: "one-off" }, (e) => events.push(e));
      expect(events.some((e) => e.type === "status" && e.text.includes("创建会话的人没有授权豆包云端 AI"))).toBe(true);
      const pending = await all<{ attempts: number; retry_at: string | null }>(app.db, "select attempts,retry_at from session_cleanup where session_id='s-1'");
      expect(pending).toHaveLength(1);
      expect(pending[0].attempts).toBe(1);
      expect(pending[0].retry_at).toBeTruthy();
    } finally { apps.mockRestore(); app.db.close(); }
  });

  it("probes models and each model's effort levels from argument errors", async () => {
    expect(await probeDoubaoCli(fake)).toEqual({ models: ["Auto", "Pro 1"], effortsByModel: { Auto: ["low", "medium", "high"], "Pro 1": ["low", "medium", "high", "xhigh", "max"] } });
  });
});

describe.skipIf(process.platform === "win32")("the shell between omem and the Doubao CLI", () => {
  const shell = async (script: string, feed?: string) => {
    const { spawn } = await import("node:child_process");
    const dir = mkdtempSync(join(tmpdir(), "doubao-shell-"));
    const exe = join(dir, "cli.sh");
    writeFileSync(exe, script, { mode: 0o755 });
    const child = spawn("/bin/sh", ["-c", DOUBAO_STDIN_SHELL, exe], { stdio: ["pipe", "pipe", "pipe"], detached: true });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    if (feed) child.stdin.write(feed);
    const code = await new Promise<number | null>((done) => {
      const t = setTimeout(() => { process.kill(-child.pid!, "SIGKILL"); done(-1); }, 5000);
      child.once("exit", (c) => { clearTimeout(t); done(c); });
    });
    rmSync(dir, { recursive: true, force: true });
    return { code, out };
  };

  it("exits with the CLI's code when the CLI quits at start, while omem still holds stdin open", async () => {
    expect(await shell("#!/bin/sh\n[ -p /dev/stdin ] && echo pipe >&2\necho busy >&2\nexit 7\n")).toEqual({ code: 7, out: "pipe\nbusy\n" });
  });

  it("hands the CLI omem's messages through a pipe", async () => {
    expect(await shell("#!/bin/sh\nread -r l; echo \"got $l\"\n", "hello\n")).toEqual({ code: 0, out: "got hello\n" });
  });
});
