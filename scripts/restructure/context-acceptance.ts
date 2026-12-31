/** Z0 backend smoke test. Always provisions a disposable library, never opens a caller's library or login home. */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as wait } from "node:timers/promises";
import { parseArgs } from "node:util";

const root = fileURLToPath(new URL("../../", import.meta.url));
const cli = join(root, "src", "cli.ts");
const fixtureAgent = fileURLToPath(new URL("./context-acceptance-agent.ts", import.meta.url));
const contract = {
  "personal-notes": { modules: ["memory", "wiki"], absent: ["flows", "rules", "coding", "intake", "mentions", "metrics", "topics"], kinds: ["sources", "search", "asks", "answers", "pages", "memory"], schedules: [] },
  "team-development": { modules: ["memory", "wiki", "flows", "coding", "rules", "intake", "supervise", "topics"], absent: ["metrics", "mentions", "studies"], kinds: ["sources", "pages", "memory", "flows", "requirements", "repo-lessons", "topics"], schedules: ["wiki-coverage", "wiki-resolve", "memory-review", "memory-organize", "work-state", "item-sweep", "heartbeat", "repo-sync", "topic-checks"] },
  "on-call": { modules: ["memory", "wiki", "rules", "intake", "mentions", "situations", "supervise", "metrics", "topics"], absent: ["flows", "coding", "studies"], kinds: ["sources", "pages", "memory", "cases", "items", "metrics", "topics"], schedules: ["heartbeat", "item-sweep", "memory-review", "wiki-resolve", "work-state", "topic-checks"] },
};
type PresetId = keyof typeof contract;
type RunDetail = { run: { id: string; status: string; error?: string; output?: { answer?: string } }; events: { type: string; data: { phase?: string; ok?: boolean; name?: string } }[] };
const { values } = parseArgs({ options: { preset: { type: "string" }, agent: { type: "string" }, "allow-real-model": { type: "boolean" } } });
assert(!values.preset || Object.hasOwn(contract, values.preset), "未知的内置预设");
assert(!!values.agent === !!values["allow-real-model"], "真实 ACP 模式同时需要 --allow-real-model 和 --agent <绝对路径>");
assert(!values.agent || isAbsolute(values.agent), "--agent 必须是调用者提供的 ACP 程序绝对路径");
const fake = !values.agent;
const mode = fake ? "fake-acp" : "caller-authorized-acp";
const selected = values.preset ? [values.preset as PresetId] : Object.keys(contract) as PresetId[];
const runRoot = mkdtempSync(join(tmpdir(), "omem-z0-"));
const token = randomBytes(24).toString("hex");
const marks = Object.fromEntries(["SRC", "WIKI", "MEM"].map(id => [id, "Z0-" + id + "-" + randomBytes(5).toString("hex")]));
const networkBlocked = "Z0 非回环 Fetch 被拒绝";
const networkGuard = "data:text/javascript," + encodeURIComponent(`
const fetchLocal = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (!["127.0.0.1", "[::1]"].includes(url.hostname) || !["http:", "https:"].includes(url.protocol)) {
    console.error(${JSON.stringify(networkBlocked)});
    throw new Error(${JSON.stringify(networkBlocked)});
  }
  return fetchLocal(input, { ...init, redirect: "error" });
};`);
const systemEnv = Object.fromEntries(["SystemRoot", "WINDIR", "ComSpec", "PATHEXT", "LANG", "LC_ALL"]
  .flatMap(key => process.env[key] === undefined ? [] : [[key, process.env[key]!]]));
function environment(home: string) {
  const systemPath = process.platform === "win32" ? [join(systemEnv.SystemRoot, "System32"), systemEnv.SystemRoot] : ["/usr/bin", "/bin"];
  return { ...systemEnv, PATH: [dirname(process.execPath), ...systemPath].join(delimiter),
    HOME: home, USERPROFILE: home, OMEM_HOME: home, XDG_CONFIG_HOME: home, XDG_DATA_HOME: home, XDG_CACHE_HOME: home,
    TEMP: home, TMP: home, TMPDIR: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(home, "empty-git-config") };
}
const nodeArgs = (home: string, args: string[]) => ["--import", networkGuard, cli, "--home", home, ...args];
function command(home: string, ...args: string[]) {
  const r = spawnSync(process.execPath, nodeArgs(home, args), { cwd: root, env: environment(home), encoding: "utf8", timeout: 30_000, windowsHide: true });
  assert.equal(r.status, 0, args.join(" ") + "：" + (r.error?.message ?? (fake ? r.stderr : "CLI 未通过")));
  assert(!r.stderr.includes(networkBlocked), "预设命令尝试了非回环 Fetch");
  return r.stdout;
}

async function start(home: string) {
  const proc = spawn(process.execPath, nodeArgs(home, ["serve", "--host", "127.0.0.1", "--port", "0"]), {
    cwd: root, env: environment(home), windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "", error: Error | undefined, attemptedNetwork = false;
  proc.on("error", e => { error = e; });
  const append = (buf: Buffer) => {
    log = (log + buf.toString()).slice(-16000);
    if (log.includes(networkBlocked)) attemptedNetwork = true;
  };
  proc.stdout.on("data", append);
  proc.stderr.on("data", append);
  let closed = false;
  proc.once("close", () => { closed = true; });
  const stop = async () => {
    if (closed) return;
    proc.kill("SIGTERM");
    for (let i = 0; i < 60 && !closed; i++) await wait(50);
    if (!closed) proc.kill("SIGKILL");
    for (let i = 0; i < 60 && !closed; i++) await wait(50);
    assert(closed, "夹具服务未退出");
  };
  try {
    for (let i = 0; i < 400 && !closed && !error; i++) {
      const base = /omem 已启动：(http:\/\/127\.0\.0\.1:\d+)/.exec(log)?.[1];
      if (base) return { base, stop, log: () => log, attemptedNetwork: () => attemptedNetwork };
      await wait(50);
    }
    throw Error("夹具服务没有启动：" + (error?.message ?? (fake ? log : String(proc.exitCode))));
  } catch (e) { await stop(); throw e; }
}

async function scenario(id: PresetId) {
  const home = join(runRoot, id);
  mkdirSync(home);
  writeFileSync(join(home, "config.json"), JSON.stringify({
    token, auth: { enabled: true }, timezone: "Asia/Shanghai",
    modules: { disabled: ["lark"] }, telegram: { enabled: false }, onebot: { enabled: false },
    embeddings: { provider: "none" }, sessions: { mergeMs: 0 },
    agents: { default: "z0", restartHold: { enabled: false }, profiles: [{
      id: "z0", transport: "acp", command: values.agent ?? process.execPath, args: fake ? [fixtureAgent] : [],
    }] },
  }), { mode: 0o600 });
  const pageDir = join(home, "library", "personal", "wiki", "guide");
  mkdirSync(pageDir, { recursive: true });
  writeFileSync(join(pageDir, "z0-fixture.md"), `---\ntitle: Z0 虚构操作手册\nkind: guide\n---\nWiki 复核号：${marks.WIKI}\n`);

  const preview = command(home, "presets", "preview", id);
  const revision = /^revision: ([a-f0-9]{64})$/m.exec(preview)?.[1];
  assert(revision, "CLI 没有返回预览版本");
  assert.equal(preview.includes("建议单独配置渠道：lark"), id !== "personal-notes");
  const applied = command(home, "presets", "apply", id, "--revision", revision);
  assert.match(applied, /定时开关已生效。 配置在服务下次启动后生效/);
  assert.doesNotMatch(applied, /跳过定时任务/);
  const server = await start(home);
  try {
    const request = (path: string, data?: Record<string, unknown>) => fetch(server.base + path, {
      method: data ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(7000),
      headers: { authorization: `Bearer ${token}`, ...(data ? { "content-type": "application/json" } : {}) },
      ...(data ? { body: JSON.stringify(data) } : {}),
    });
    const json = async <T>(path: string, data?: Record<string, unknown>): Promise<T> => {
      const res = await request(path, data);
      if (!res.ok) throw Error(`${path}: HTTP ${res.status}${fake ? " " + await res.text().catch(() => "") : ""}`);
      return res.json() as Promise<T>;
    };
    const catalog = await json<{ presetId: string }>("/api/presets");
    assert.equal(catalog.presetId, id);
    const repeated = await json<{ status: string; changes: { path: string }[] }>("/api/presets/" + id + "/preview", {});
    assert.notEqual(repeated.status, "blocked");


    const expected = contract[id];
    const modules = (await json<{ id: string }[]>("/api/modules")).map(m => m.id);
    for (const m of expected.modules) assert(modules.includes(m), id + " 缺模块 " + m);
    for (const m of ["lark", ...expected.absent]) assert(!modules.includes(m), id + " 不该启用 " + m);
    const context = await json<{ kinds: { id: string; effectiveEnabled: boolean }[]; restartRequired: boolean }>("/api/context");
    const kinds = context.kinds.filter(c => c.effectiveEnabled).map(c => c.id);
    assert.equal(context.restartRequired, false);
    for (const k of expected.kinds) assert(kinds.includes(k), id + " 缺种类 " + k);
    if (id === "personal-notes") assert.deepEqual([...kinds].sort(), [...expected.kinds].sort());
    if (id === "on-call") assert(!kinds.includes("flows") && !kinds.includes("requirements"));
    const { schedules } = await json<{ schedules: { kind: string; id: string; enabled: boolean }[] }>("/api/schedules");
    // Core maintenance (peer sync, retention) is outside the presets. Test managed business schedules only.
    const managed = new Set([
      "heartbeat", "activity", "asks-backfill", "note-review", "item-sweep", "quality-audit", "profile-review",
      "outcome-review", "repo-sync", "digest", "platform-sync", "archive-sweep", "memory-review", "memory-organize",
      "dream", "wiki-coverage", "miss-scout", "wiki-resolve", "work-state", "learn", "learning-digest", "replay",
      "eval-collect", "item-digest", "item-provider-sync", "review-thread-sync", "brief", "weekly-report", "topic-checks",
    ]);
    const active = schedules.filter(s => s.enabled && managed.has(s.id)).map(s => s.id).sort();

    assert.equal((await request("/api/lark/chats")).status, 404);
    for (const [module, url] of [["flows", "/api/flows"], ["mentions", "/api/mentions"], ["metrics", "/api/metrics"]] as const)
      if (!modules.includes(module)) assert.equal((await request(url)).status, 404, "关闭模块仍暴露接口：" + url);

    const source = await json<{ id: string; ingestRun: string | null }>("/api/sources/text", {
      space: "personal", title: "Z0 虚构发布清单", kind: "note", text: "材料叫号：" + marks.SRC, ingest: false,
    });
    assert.equal(source.ingestRun, null);
    assert.match(source.id, /^s[a-z0-9]+$/);
    const memory = await json<{ id: string }>("/api/memories", {
      space: "personal", kind: "fact", subject: "Z0 虚构发版", content: "记忆通知号：" + marks.MEM,
    });
    assert.match(memory.id, /^m[a-z0-9]+$/);
    const posted = await json<{ runId: string }>("/api/ask", {
      space: "personal",
      text: `Z0_SOURCE=${source.id} Z0_MEMORY=${memory.id}\n请找出虚构发布清单的材料叫号、操作手册的 Wiki 复核号、记忆里的通知号。请实际使用 read_source（第 1 行）、read_page (personal/guide/z0-fixture) 和 recall（主题“Z0 虚构发版”），回答并把三条出处写成 src:${source.id}#L1、wiki:personal/guide/z0-fixture、mem:${memory.id}。不要写入或外送任何内容。`,
    });
    assert.match(posted.runId, /^r[a-z0-9]+$/);
    let detail: RunDetail | undefined;
    const deadline = Date.now() + (fake ? 22_000 : 600_000);
    do {
      detail = await json<RunDetail>("/api/runs/" + posted.runId);
      if (!["queued", "running"].includes(detail.run.status)) break;
      await wait(150);
    } while (Date.now() < deadline);
    const run = detail.run;
    assert.equal(run.status, "done", (fake ? "" : "调用者提供的 ACP 没有完成验收回合：") + (run.error ?? "") + "\n" + server.log());
    const answer = run.output?.answer ?? "";
    for (const ref of [`src:${source.id}#L1`, "wiki:personal/guide/z0-fixture", `mem:${memory.id}`, ...Object.values(marks)])
      assert(answer.includes(ref), "未见应有证据：" + ref);
    const tools = new Set(detail.events.filter(e => e.type === "tool-call" && e.data.phase === "end" && e.data.ok).map(e => e.data.name?.replace(/^omem_call → /, "")));
    for (const name of ["read_source", "read_page", "recall"]) assert(tools.has(name), "成功工具事件中缺 " + name + "：" + [...tools].join(", "));
    const listed = await json<{ runs: { kind: string }[] }>("/api/runs?all=true");
    const kindsOfRuns = listed.runs.map(r => r.kind);
    const closedRuns = id === "personal-notes"
      ? ["flow-stage", "code", "review", "mention", "listen-triage", "supervise", "heartbeat", "item-follow"]
      : id === "team-development" ? ["mention", "study-trial"] : ["flow-stage", "code", "review", "study-trial"];
    for (const kind of closedRuns) assert(!kindsOfRuns.includes(kind), "新库出现已关闭的运行 " + kind);
    assert(!server.attemptedNetwork(), "服务尝试了非回环 Fetch");
    assert.deepEqual(active, [...expected.schedules].sort(), id + " 冷启动的业务定时与已确认的预设不一致");
    assert.equal(repeated.status, "unchanged", id + " 再预览仍有变化：" + repeated.changes.map(c => c.path).join(","));
    return { preset: id, mode, modelQualityVerified: false, browserVerified: false, modules: modules.sort(), kinds: kinds.sort(),
      enabledBusinessSchedules: active, verifiedTools: ["read_source", "read_page", "recall"], citations: 3 };
  } finally { await server.stop(); }
}

try {
  for (const id of selected) {
    try { console.log("Z0 " + JSON.stringify(await scenario(id))); }
    catch (e) { console.error(id + "：" + (e as Error).message); process.exitCode = 1; }
  }
} finally { rmSync(runRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }); }
