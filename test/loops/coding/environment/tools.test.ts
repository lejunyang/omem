import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { registerCredential } from "../../../../src/kernel/agent/credentials/credential-registry.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { run } from "../../../../src/core/db.ts";
import { git } from "../../../../src/core/git.ts";
import { createSpace, updateSpace } from "../../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser } from "../../../../src/core/users.ts";
import { callTool, revokeToolToken } from "../../../../src/agents/tools.ts";
import { addRunEvent, createRun, getRun, ResumeRunAt, setRunOutput } from "../../../../src/kernel/agent/run/runs.ts";
import { prepareRun } from "../../../../src/kernel/agent/run/runner.ts";
import { upsertItem } from "../../../../src/context/items/store.ts";
import { saveFlow } from "../../../../src/loops/flows/definitions.ts";
import { advance, flowStageCards, reportStage, startFlow } from "../../../../src/loops/flows/engine.ts";
import { getStage } from "../../../../src/loops/flows/store.ts";
import { askCard } from "../../../../src/adapters/channels/lark/cards/lark-asks.ts";
import { askUrgency } from "../../../../src/kernel/asks/ask-urgency.ts";
import { answerAsk, cancelAsk, getAsk, listAsks } from "../../../../src/kernel/asks/asks.ts";
import { coderTurn } from "../../../../src/loops/coding/environment/blocked.ts";
import { addTask, getTask, updateTask } from "../../../../src/loops/coding/tasks/store.ts";
import { queueRecheck } from "../../../../src/loops/coding/checks/recheck.ts";
import { authorize, decisions } from "../../../../src/loops/coding/environment/approvals.ts";
import { viewOf } from "../../../../src/loops/coding/environment/bindings.ts";
import { environmentAction } from "../../../../src/loops/coding/environment/operations.ts";
import { inventory } from "../../../../src/loops/coding/environment/install.ts";
import { prepareRepositories } from "../../../../src/loops/coding/environment/prepare.ts";
import { installer, planFor, readProject } from "../../../../src/loops/coding/environment/project.ts";
import { needSchema, reportSchema, supplementTools, type Report } from "../../../../src/loops/coding/environment/recipe.ts";
import { interruptForRequests } from "../../../../src/loops/coding/environment/requests.ts";
import { waitingForEnvironment, withEnvironmentWait } from "../../../../src/loops/coding/environment/wait.ts";
import { repositoryCommand } from "../../../../src/loops/coding/run/checks.ts";
import { work } from "../code-loop-fixture.ts";
import { testApp } from "../../../helpers.ts";

let app: Awaited<ReturnType<typeof testApp>>, dir: string, id: string, bin: string, log: string;
const space = "project-a", signal = new AbortController().signal;
const tree = () => ({ path: dir, space, commits: true, branch: "work", base: "HEAD" });
const need = { kind: "npm", name: "workkit", package: "@example/workkit", version: "2.4.0" } as const;
const report: Report = { space, tools: [need], evidence: ["AGENTS.md"], setup: { manager: "workkit", action: "install" } };
const command = "pnpm install --frozen-lockfile";
function sh(...args: string[]) {
  const result = git(dir, ["-c", "user.name=Example", "-c", "user.email=example@example.com", ...args]);
  if (!result.ok) throw new Error(result.stderr);
}
function files(contents: Record<string, string>) {
  for (const [name, text] of Object.entries(contents)) writeFileSync(join(dir, name), text);
  sh("add", "-A");
  sh("commit", "-qm", "调整项目要求");
}
function guide() {
  files({ "AGENTS.md": "先装 npm 包 @example/workkit@2.4.0，再运行 `workkit install`。", "pnpm-lock.yaml": "lockfileVersion: '9.0'",
    "package.json": JSON.stringify({ packageManager: "pnpm@9.3.2" }), ".gitignore": ".ready\n" });
}
const tool = (name: string, content: string) => writeFileSync(join(bin, name), "#!/bin/sh\nset -eu\n" + content + "\n", { mode: 0o755 });
async function attempt(jobId = id) {
  await run(app.db, "update runs set status='running' where id=?", jobId);
  const ctx = { app, run: await getRun(app, jobId), event: vi.fn(), signal, output: (output: Record<string, unknown>) => setRunOutput(app, jobId, output) };
  return withEnvironmentWait(ctx, () => prepareRepositories({ ...ctx, worktrees: [tree()] }));
}
async function approval(jobId = id) {
  await expect(attempt(jobId)).rejects.toBeInstanceOf(ResumeRunAt);
  const wait = waitingForEnvironment(await getRun(app, jobId));
  expect(wait, JSON.stringify(wait)).toMatchObject({ reason: "approval", approval: expect.any(String) });
  await run(app.db, "update runs set status='queued',not_before=? where id=?", "2099-01-01T00:00:00.000Z", jobId);
  return wait!.approval!;
}
async function job(flow?: { itemId: string; parentId: string }) {
  const job = await createRun(app, { kind: "code", spaceId: space, userId: "owner", title: "改报表", parentId: flow?.parentId, input: { taskMode: true, repos: [space], ...(flow && { itemId: flow.itemId }) } });
  await setRunOutput(app, job.id, { worktrees: [tree()] });
  return job.id;
}
beforeEach(async () => {
  app = await testApp();
  dir = join(app.home, "repo");
  bin = join(app.home, "bin-test");
  log = join(app.home, "log");
  mkdirSync(dir);
  mkdirSync(bin);
  sh("init", "-qb", "work");
  vi.stubEnv("PATH", [bin, process.env.PATH].join(delimiter));
  await createSpace(app, { id: space, name: "示例工程", kind: "repo", rootPath: dir });
  id = await job();
  app.config.agents.profiles.push({ id: "fake", name: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")],
    env: { FAKE_MODE: "tasks", FAKE_ENVIRONMENT: JSON.stringify(report), FAKE_TOOL_LOG: join(app.home, "calls") }, idleTimeoutMs: 30000 });
  app.config.agents.default = "fake";
  tool("osdk", "exit 1");
  tool("npm", "exit 1");
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await app.events.emit("close");
  app.db.close();
  rmSync(app.home, { recursive: true, force: true });
});

it("模型交项目入口，审批后安装指定 CLI，准备、编码和检查都能用，禁止绕回底层锁文件", async () => {
  guide();
  tool("pnpm", `echo wrong >> '${log}'; exit 1`);
  tool("npm", `
test "$1" = install && test "$2" = --prefix
echo "$*" >> '${log}'
mkdir -p "$3/node_modules/@example/workkit"
echo '{"name":"@example/workkit","version":"2.4.0","bin":{"workkit":"main.js"}}' > "$3/node_modules/@example/workkit/package.json"
echo 'if (process.argv[2] === "install") require("fs").writeFileSync(".ready","done"); else console.log("2.4.0");' > "$3/node_modules/@example/workkit/main.js"
`);
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    const ask = await approval();
    expect(existsSync(log)).toBe(false);
    expect((await listAsks(app, { status: "pending" })).find(a => a.id === ask)?.question).toContain("workkit install");
    await createUser(app, { id: "other", name: "小林" });
    const headers = { authorization: `Bearer ${await createApiToken(app, "other", "test")}` };
    const url = "/api/coding/environment";
    expect((await server.inject({ method: "GET", url, headers })).statusCode).toBe(403);
    expect((await server.inject({ method: "GET", url: `/api/coding/runs/${id}/environment`, headers })).statusCode).toBeGreaterThanOrEqual(403);
    const pending = await server.inject({ method: "GET", url });
    expect(pending.statusCode, pending.body).toBe(200);
    expect(pending.json()).toMatchObject({ waiting: [{ ask, id, space: "示例工程" }], cached: 1 });
    await expect(answerAsk(app, ask, { by: "other", choice: 2 })).rejects.toThrow();
    await answerAsk(app, ask, { by: "owner", choice: 1 });
    expect(waitingForEnvironment(await getRun(app, id))?.requestedAt).toBeTruthy();
    await attempt();
    const args = readFileSync(log, "utf8");
    expect(args).toContain("--ignore-scripts");
    expect(args).toContain("@example/workkit@2.4.0");
    expect(args).not.toContain("wrong");
    expect(readFileSync(join(dir, ".ready"), "utf8")).toBe("done");
    expect((await inventory(app))[0]).toMatchObject({ version: "2.4.0", source: "npm" });
    expect((await decisions(app))[0].scope).toBe("repository");
    const runNow = await getRun(app, id);
    expect(runNow.output.environments).toMatchObject([{ status: "ready", command: "workkit install", origin: "agent" }]);
    const checked = await repositoryCommand(app, runNow, tree(), "workkit --version", signal);
    expect(checked.code, checked.output).toBe(0);
    expect(checked.output.trim()).toBe("2.4.0");
    const prep = await prepareRun(app, { actor: { role: "coder" }, role: "coder", runId: id, spaceId: space, cwd: dir, worktrees: [tree()] });
    try {
      expect(prep.mcp.env?.PATH).toContain("coding-tools");
      expect(prep.mcp.backendPath).toBeTruthy();
      expect(prep.mcp.backendPath).not.toContain("coding-tools");
    } finally { await revokeToolToken(prep.token); }
    const second = await job();
    await attempt(second);
    expect(readFileSync(log, "utf8")).toBe(args);
    expect(readFileSync(join(app.home, "calls"), "utf8").trim().split("\n")).toHaveLength(1);
    const settings = (await server.inject({ method: "GET", url })).json();
    expect(settings.tools).toContainEqual(expect.objectContaining({ version: "2.4.0", available: true, source: "npm" }));
    expect(settings.decisions).toMatchObject([{ id: ask, scope: "repository" }]);
    const revokeUrl = `${url}/decisions/${ask}`;
    expect((await server.inject({ method: "DELETE", url: revokeUrl, headers })).statusCode).toBe(403);
    expect((await server.inject({ method: "DELETE", url: revokeUrl })).statusCode).toBe(200);
    expect(await decisions(app)).toHaveLength(0);
    const different = await approval(second);
    expect(different).not.toBe(ask);
    await answerAsk(app, different, { by: "owner", choice: 3 });
    await expect(attempt(second)).rejects.toThrow("没有允许");
    expect((await listAsks(app, { status: "pending" })).length).toBe(0);
  } finally { await server.close(); }
}, 30_000);

it("带环境变量的准备命令也识别包名，用清单版本覆盖全局同名命令，保留原参数", async () => {
  guide();
  files({ "package.json": JSON.stringify({ packageManager: "@example/workkit@2.4.0" }) });
  const item = await upsertItem(app, undefined, { title: "项目甲的评审", spaceId: "personal", kind: "todo" }, "user");
  await saveFlow(app, JSON.stringify({ id: "work-stage", name: "项目检查", stages: [{ id: "check", name: "发起检查", by: { run: {} }, note: "发起一轮检查" }] }), "user");
  await startFlow(app, item.id, "work-stage", { actor: "owner", userId: item.userId });
  const stage = () => getStage(app, item.id, "check");
  const carrier = (await stage()).control.runId!;
  id = await job({ itemId: item.id, parentId: carrier });
  const setupCommand = `CI=true MODE=dev PATH="${bin}:$PATH" workkit i --frozen-lockfile`;
  await updateSpace(app, space, { settings: { setupCommand } });
  expect(installer(setupCommand)).toMatchObject({ name: "workkit", path: true });
  expect(installer('PATH="$(tool where node)/bin:$PATH" workkit i')).toMatchObject({ name: "workkit" });
  const project = readProject(dir, setupCommand, setupCommand);
  const suggested: Report = { ...report, tools: [{ ...need, version: "latest" }] };
  expect(planFor(project, suggested)).toMatchObject({ command: setupCommand, tools: expect.arrayContaining([need]) });
  expect(() => planFor(project, { ...report, tools: [{ ...need, package: "@example/other" }] })).toThrow("packageManager");
  app.config.agents.profiles.find(p => p.id === "fake")!.env.FAKE_ENVIRONMENT = JSON.stringify(suggested);
  tool("workkit", "echo wrong > .ready; exit 1");
  tool("npm", `
echo "$*" >> '${log}'
mkdir -p "$3/node_modules/@example/workkit"
echo '{"name":"@example/workkit","version":"2.4.0","bin":{"workkit":"main.js"}}' > "$3/node_modules/@example/workkit/package.json"
echo 'require("fs").writeFileSync(".ready", process.env.MODE+" "+process.argv.slice(2).join(" "));' > "$3/node_modules/@example/workkit/main.js"
`);
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    let ask = await approval();
    const original = await getAsk(app, ask);
    expect(original.stageCard).toMatchObject({ linked: true, itemTitle: item.title });
    expect(await askUrgency(app, original)).toBe("urgent");
    expect(original.question).toContain("workkit i --frozen-lockfile");
    expect(original.question).not.toContain(bin);
    const sent = JSON.stringify(await askCard(app, original));
    expect(sent).toContain("等你批准安装");
    expect(sent).toContain("允许所有仓库");
    expect(sent).not.toContain("我已处理");
    // The original card's flow link must work even if the parent hasn't reported the block yet.
    expect((await flowStageCards(app, item.id, item.userId)).get("check")?.askId).toBe(ask);
    expect((await stage()).control.waitFor).toBeUndefined();
    await reportStage(app, item.id, "check", { state: "blocked", evidence: [id], note: "等待项目安装", waitingOn: "你批准安装", choices: [{ label: "代替授权的建议" }] },
      { actor: "assistant", runId: carrier, userId: item.userId });
    await run(app.db, "update runs set status='done' where id=?", carrier);
    expect((await stage()).askId).toBeNull();
    const linked = (await flowStageCards(app, item.id, item.userId)).get("check");
    expect(linked?.askId).toBe(ask);
    expect(linked?.options.map(o => o.label)).toEqual(original.options.map(o => o.label));
    expect((await listAsks(app, { status: "pending" })).map(a => a.id)).toEqual([ask]);
    await cancelAsk(app, ask, "该提问已失效");
    await advance(app, item.id);
    const expired = (await flowStageCards(app, item.id, item.userId)).get("check")!;
    expect(expired.askId).toBeNull();
    expect(expired.links?.[0].url).toContain(`#/code/${id}`);
    const status = await environmentAction(app, "owner", id, { action: "status" });
    expect(status.wait?.approval).toBeUndefined();
    expect(status.wait?.message).toContain("失效");
    expect((await stage()).state).toBe("blocked");
    await environmentAction(app, "owner", id, { action: "resume" });
    ask = await approval();
    expect(ask).not.toBe(original.id);
    expect((await flowStageCards(app, item.id, item.userId)).get("check")?.askId).toBe(ask);
    await answerAsk(app, ask, { by: "owner", choice: 2 });
    await attempt();
    await advance(app, item.id);
    expect(await stage()).toMatchObject({ state: "doing", attempt: 1, askId: null, control: { waitFor: { run: id } } });
    expect((await flowStageCards(app, item.id, item.userId)).get("check")).toMatchObject({ linked: true, askId: null, options: [] });
    expect(readFileSync(log, "utf8")).toContain("@example/workkit@2.4.0");
    expect(readFileSync(join(dir, ".ready"), "utf8")).toBe("dev i --frozen-lockfile");
    const wrong = await callTool({ app, role: "coder", runId: id, actor: "agent", tools: new Set(["request_install"]), spaces: [space], spaceId: space, userId: "owner" },
      "request_install", { space, tool: { ...need, version: "latest" } });
    expect(wrong.isError).toBe(true);
    expect(wrong.text).toContain("本次补装不能更换");
    expect((await getRun(app, id)).output.installRequests).toBeUndefined();

    // The same authorised package can be reused by another eligible initiator, never with a different version.
    const second = "project-b", folder = join(app.home, "another-project");
    mkdirSync(folder);
    expect(git(folder, ["init", "-q", "-b", "work"]).ok).toBe(true);
    await createSpace(app, { id: second, name: "项目乙", kind: "repo", rootPath: folder });
    await createUser(app, { id: "member-a", name: "小林" });
    await addMember(app, second, "member-a", "editor");
    const other = await createRun(app, { kind: "code", taken: true, spaceId: second, userId: "member-a", title: "项目乙的检查", input: { repos: [second] } });
    const checkout = { ...tree(), space: second, path: folder };
    await setRunOutput(app, other.id, { worktrees: [checkout] });
    const ctx = { app, job: other, run: other, tree: checkout, signal, event: vi.fn(), phase: "prepare" as const };
    const key = readProject(folder, "", null).key;
    await expect(authorize(ctx, key, need)).resolves.toMatchObject({ scope: "all", ask });
    await expect(authorize(ctx, key, { ...need, version: "2.4.1" })).rejects.toMatchObject({ issue: { reason: "approval" } });
    const pending = await listAsks(app, { status: "pending" });
    expect(pending).toHaveLength(1);
    await expect(answerAsk(app, pending[0].id, { by: "member-a", choice: 0 })).rejects.toThrow();
    await addMember(app, second, "member-a", "reader");
    await expect(authorize(ctx, key, need)).rejects.toThrow("编码权限");
  } finally { await server.close(); }
}, 30_000);

it("已信任的私有安装器只接到核准的版本和独立目录，插件停用后旧安装失效", async () => {
  guide();
  const plugin = { kind: "plugin", name: "workkit", source: "example:dev", version: "2.4.0" };
  app.config.agents.profiles.find(p => p.id === "fake")!.env.FAKE_ENVIRONMENT = JSON.stringify({ ...report, tools: [plugin] });
  const install = vi.fn(async ({ directory, version }: { directory: string; version: string }) => {
    expect(directory).not.toContain(dir);
    mkdirSync(join(directory, "bin"));
    writeFileSync(join(directory, "bin/workkit"), `#!/bin/sh\nif test "$1" = install; then echo yes > .ready; else echo ${version}; fi\n`, { mode: 0o755 });
  });
  const drop = await registerCredential("example", { id: "dev", name: "开发工具", login: async () => ({ user: "demo" }), provides: { codingTools: [{ name: "workkit", install }] } });
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    const ask = await approval();
    expect(install).not.toHaveBeenCalled();
    await answerAsk(app, ask, { by: "owner", choice: 2 });
    await attempt();
    expect(install).toHaveBeenCalledOnce();
    expect(install.mock.calls[0][0]).toMatchObject({ version: "2.4.0" });
    expect(readFileSync(join(dir, ".ready"), "utf8").trim()).toBe("yes");
    expect((await decisions(app))[0]).toMatchObject({ scope: "all", intent: { tool: plugin } });
    drop();
    await expect(repositoryCommand(app, await getRun(app, id), tree(), "workkit --version", signal)).rejects.toThrow("安装已变化");
  } finally { drop(); await server.close(); }
}, 30_000);

it("缺某一版 SDK，审批时项目有变化则失效。重识别、安装、核验实际版本，申请只执行一次", async () => {
  files({ ".go-version": "9.1" });
  tool("go", "echo go version go1.18.3 linux");
  const store = join(app.home, "store");
  tool("osdk", `
case "$2" in
go@9.2|go@9.2.1) root='${store}/9.2.1' ;;
*) exit 1 ;;
esac
if [ "$1" = install ]; then
 echo "$*" >> '${log}'
 mkdir -p "$root/bin"
 printf '#!/bin/sh\\necho go version go9.2.1 linux\\n' > "$root/bin/go"
 chmod +x "$root/bin/go"
fi
test -x "$root/bin/go" && echo "$root"
`);
  const first = await approval();
  files({ ".go-version": "9.2" });
  await expect(answerAsk(app, first, { by: "owner", choice: 0 })).rejects.toThrow("已变化");
  await answerAsk(app, first, { by: "owner", choice: 3 });
  const second = await approval();
  await answerAsk(app, second, { by: "owner", choice: 0 });
  await attempt();
  expect((await getRun(app, id)).output.environments).toMatchObject([{ tools: [{ version: "9.2.1", source: "osdk" }] }]);
  const result = await repositoryCommand(app, await getRun(app, id), tree(), "go version", signal);
  expect(result.output).toContain("9.2.1");
  await attempt(await job());
  expect(readFileSync(log, "utf8")).toBe("install go@9.2\n");
});

it("仓库配置和专用管理器优先，说明变化失效，不能提交下载脚本、选项或替换系统入口", async () => {
  guide();
  const project = readProject(dir, "", command);
  expect(project.inspect).toBe(true);
  expect(planFor(project, report)).toMatchObject({ origin: "agent", command: "workkit install" });
  expect(planFor(readProject(dir, "none", null)).command).toBeNull();
  expect(planFor(readProject(dir, "make deps", "make deps")).command).toBe("make deps");
  expect(() => planFor(project, { ...report, setup: "default" })).toThrow("专用管理器");
  expect(() => planFor(project, { ...report, setup: { manager: "pnpm", action: "install" } })).toThrow("专用安装");
  expect(() => planFor(project, { ...report, evidence: ["unknown"] })).toThrow("引用");
  for (const packageName of ["../dir", "git+ssh://example", "https://example.com", "-g", "abc;true", "a b", "file:x"]) {
    expect(needSchema.safeParse({ ...need, package: packageName }).success).toBe(false);
  }
  for (const name of ["node", "git", "sh", "../bin", "abc && exit"]) expect(needSchema.safeParse({ ...need, name }).success).toBe(false);
  expect(reportSchema.safeParse({ ...report, setup: { manager: "npm", action: "ci", flags: ["--prefix=/"] } }).success).toBe(false);
  files({ "AGENTS.md": "开发方式变了。" });
  expect(readProject(dir, "", command).key).not.toBe(project.key);
});

it("只有开发说明也识别管理器简写，动作和程序名需要逐字对应。补装可收窄 SDK 要求，不能换项目版本", () => {
  files({ "README.md": "安装 @example/workkit@2.4.0 后运行 `workkit i`。" });
  const project = readProject(dir, "", null);
  expect(project.inspect).toBe(true);
  const short = { ...report, evidence: ["README.md"], setup: { manager: "workkit", action: "i" as const } };
  expect(planFor(project, short).command).toBe("workkit i");
  expect(() => planFor(project, { ...short, setup: { manager: "kit", action: "i" } })).toThrow("没有这条安装命令");
  expect(() => planFor(project, { ...short, setup: { manager: "workkit", action: "install" } })).toThrow("没有这条安装命令");
  const pinned = { kind: "sdk", name: "node", version: "20.1.0" } as const;
  expect(supplementTools([{ ...pinned, version: "20" }], [pinned])).toEqual([pinned]);
  expect(supplementTools([pinned], [{ kind: "sdk", name: "node" }])).toEqual([pinned]);
  expect(() => supplementTools([pinned], [{ ...pinned, version: "21" }])).toThrow("不能更换");
  files({ "README.md": "开发工具另见清单", "package.json": JSON.stringify({ packageManager: "pnpm@9.3.2" }) });
  const plan = planFor(readProject(dir, "", command), { space, evidence: ["package.json"], tools: [{ kind: "sdk", name: "pnpm", version: "8" }], setup: "default" });
  expect(plan.tools).toContainEqual({ kind: "sdk", name: "pnpm", version: "9.3.2" });
});

it("只接受当前交办的编码者在本仓库申请，重复申请不会增加修改项", async () => {
  files({ "main.ts": "export {}" });
  await run(app.db, "update runs set status='running' where id=?", id);
  const invoke = (role: string, repo = space) => callTool({ app, role, runId: id, actor: "agent", tools: new Set(["request_install"]), spaces: [space], spaceId: space, userId: "owner" },
    "request_install", { space: repo, tool: { kind: "sdk", name: "python", version: "3.12" } });
  expect((await invoke("assistant")).isError).toBe(true);
  expect((await invoke("coder", "not-here")).isError).toBe(true);
  expect((await invoke("coder")).isError).toBe(false);
  expect((await invoke("coder")).isError).toBe(false);
  expect((await getRun(app, id)).output.installRequests).toHaveLength(1);
  await expect(interruptForRequests(app, id)).rejects.toThrow("保留工作区");
});

it("仓库检查才报告缺 SDK，重查运行申请并补齐后只重新检查，不另起编码轮", async () => {
  files({ "main.ts": "export {}" });
  tool("go", "echo 'go@9.3 is not installed'; exit 1");
  await updateSpace(app, space, { settings: { checkCommand: "go version" } });
  await setRunOutput(app, id, { repos: [{ space, check: null }], coderSummary: "已完成", verdict: "approved" });
  await run(app.db, "update runs set status='done' where id=?", id);
  const check = await queueRecheck(app, id, "owner");
  await expect(work(app, check.id)).rejects.toBeInstanceOf(ResumeRunAt);
  expect(waitingForEnvironment(await getRun(app, check.id))).toMatchObject({ phase: "recheck", tool: "go", automatic: true });
  await expect(work(app, check.id)).rejects.toBeInstanceOf(ResumeRunAt);
  const ask = waitingForEnvironment(await getRun(app, check.id))!.approval!;
  expect(ask).toBeTruthy();
  await answerAsk(app, ask, { by: "owner", choice: 0 });
  tool("go", "echo go version go9.3.5 linux");
  expect(await work(app, check.id)).toMatchObject({ passed: true });
  expect((await getRun(app, id)).output).toMatchObject({ coderSummary: "已完成", verdict: "approved", repositoryCheckEvidence: [{ passed: true }] });
});

it("旧编码者报告环境故障时保留修改项。成功完成的项和上次的旧事件不影响恢复", async () => {
  files({ "file.ts": "export {}" });
  await run(app.db, "update runs set status='running' where id=?", id);
  const t = await addTask(app, id, { title: "准备报表", kind: "build", state: "coding" }, "owner");
  await updateTask(app, id, t.seq, { coderRun: id });
  const ctx = { app, run: await getRun(app, id), signal, event: vi.fn(), output: vi.fn() };
  const trouble = () => addRunEvent(app, id, "status", { commandTrouble: { program: "git", reason: "sandbox" } });
  await expect(coderTurn(ctx, trouble)).rejects.toMatchObject({ phase: "coding", issue: { reason: "sandbox" } });
  expect(await coderTurn(ctx, async () => "ok")).toBe("ok");
  await expect(coderTurn(ctx, async () => {
    const result = await callTool({ app, role: "coder", runId: id, actor: "agent", tools: new Set(["report_task"]), spaces: [space], spaceId: space, userId: "owner" },
      "report_task", { task: t.seq, kind: "blocked", reason: "osdk-shim: go@9.3 is not installed" });
    expect(result.isError, result.text).toBe(false);
  })).rejects.toMatchObject({ phase: "coding", issue: { reason: "sdk", tool: "go", version: "9.3" } });
  expect(await getTask(app, id, t.seq)).toMatchObject({ state: "coding", coderRun: id });
  await updateTask(app, id, t.seq, { state: "done" });
  await coderTurn(ctx, trouble);
});

it("真实编码角色中途申请后保留工作区，接回同一运行且不重新拆项", async () => {
  files({ ".gitignore": ".interrupted\n", "main.ts": "export {}" });
  const profile = app.config.agents.profiles.find(p => p.id === "fake")!;
  profile.env.FAKE_REQUEST_INSTALL = JSON.stringify({ space, tool: { kind: "sdk", name: "go", version: "9.7" } });
  const job = await createRun(app, { kind: "code", spaceId: space, userId: "owner", title: "核对工具", input: { task: "核对当前工作区的开发工具", taskMode: false, preCheck: false, repos: [space] } });
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    await expect(work(app, job.id)).rejects.toBeInstanceOf(ResumeRunAt);
    const paused = await getRun(app, job.id);
    expect(waitingForEnvironment(paused)).toMatchObject({ phase: "coding", automatic: true });
    expect(paused.output.coderSummary).toBeUndefined();
    const checkout = (paused.output.worktrees as { path: string }[])[0];
    expect(readFileSync(join(checkout.path, ".interrupted"), "utf8")).toBe("first");
    tool("go", "echo go version go9.7.3 linux");
    expect((await work(app, job.id)).verdict).toBe("no-changes");
    expect(readFileSync(join(checkout.path, ".interrupted"), "utf8")).toContain("firstgo version go9.7.3");
    expect((await getRun(app, job.id)).output).toMatchObject({ environmentWait: null, installRequests: [{ ready: expect.any(String) }] });
  } finally { await server.close(); }
}, 30_000);

it("同一轮两个仓库各用自己的 SDK，目录名带空格也能选对", async () => {
  const bindings = ["1", "2"].map(version => {
    const root = join(app.home, "sdk" + version), cwd = join(app.home, "project " + version);
    mkdirSync(root);
    mkdirSync(cwd);
    writeFileSync(join(root, "go"), `#!/bin/sh\necho ${version}\n`, { mode: 0o755 });
    return { dir: cwd, tools: [{ root, bin: root, version, need: { kind: "sdk" as const, name: "go" as const, version } }] };
  });
  const view = viewOf(app, bindings);
  for (const { dir: cwd, tools } of bindings) {
    expect(execFileSync(join(view.bin!, "go"), ["version"], { cwd, encoding: "utf8" }).trim()).toBe(tools[0].version);
  }
  tool("go", "echo default");
  const mixed = viewOf(app, [bindings[0], { dir: bindings[1].dir, tools: [] }]);
  const runGo = (cwd: string) => execFileSync("go", ["version"], { cwd, encoding: "utf8", env: { PATH: [mixed.bin, bin].join(delimiter) } }).trim();
  expect(runGo(bindings[0].dir)).toBe("1");
  expect(runGo(bindings[1].dir)).toBe("default");
});
