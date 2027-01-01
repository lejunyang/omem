import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { vi } from "vitest";
import * as util from "../../../src/core/util.ts";
import { agentProfileSchema } from "../../../src/core/config.ts";
import { testApp } from "../../helpers.ts";
import { createSpace, updateSpace } from "../../../src/core/spaces.ts";
import { createUser, updateUser, addMember } from "../../../src/core/users.ts";
import { all, run, dbLater } from "../../../src/core/db.ts";
import { remember } from "../../../src/context/memory/store.ts";
import { upsertItem } from "../../../src/context/items/store.ts";
import { pageBase, writePage } from "../../../src/context/wiki/pages/storage.ts";
import { setEmbedderForTests, embedPendingRows } from "../../../src/context/search/vectors/embeddings.ts";
import { prepareSkillVectors } from "../../../src/context/skills/skill-suggest.ts";
import { closeReadProcess } from "../../../src/context/search/read-process.ts";
import { forgetSkillCache } from "../../../src/kernel/agent/prompt/specs.ts";
import { addMessage, createThread, threadMessages, updateThread } from "../../../src/kernel/agent/session/threads.ts";
import { threadTurn, releaseAll } from "../../../src/kernel/agent/session/sessions.ts";
import { createRun, addRunEvent, getRun, setRunOutput } from "../../../src/kernel/agent/run/runs.ts";
import { runRole } from "../../../src/kernel/agent/run/runner.ts";
import type { RunContext } from "../../../src/kernel/agent/run/runs.ts";
import type { AgentRequest, AgentResult } from "../../../src/kernel/agent/types.ts";
import type { AcpHandle, AcpOpenOptions } from "../../../src/kernel/agent/acp/types.ts";
import type { App } from "../../../src/core/app.ts";
import type { FastifyInstance } from "fastify";

export const FIXED_NOW = "2026-12-01T02:00:00.000Z";
export const branches = [
  "session-first", "session-continue", "session-rebuild", "experience-over-threshold",
  "with-vectors", "without-vectors", "guest", "member", "with-profile",
  "board", "shadow", "replay", "with-focus", "without-focus", "work-state-updated", "scene-capability-changed",
  "task-with-vectors", "task-without-vectors", "task-experience-over-threshold", "guest-role", "task-ingest",
] as const;
export type Branch = typeof branches[number];
export type PromptReceipt = { system: string; message: string; systemSent: boolean };

// Only the model boundary is replaced. All context selection and string assembly run in production code.
const boundary = { real: false, nextId: 0, receipts: [] as PromptReceipt[] };
async function stubAgentBoundary() {
  vi.spyOn(util, "newId").mockImplementation((prefix = "") => `${prefix}baseline${String(++boundary.nextId).padStart(4, "0")}`);
  if (boundary.real) return;
  const acp = await import("../../../src/kernel/agent/acp/acp.ts");
  const dispatch = await import("../../../src/kernel/agent/run/dispatch.ts");
  vi.spyOn(acp, "openAcp").mockImplementation(async (_profile, options: AcpOpenOptions) => {
    let alive = true;
    const handle: AcpHandle = {
      sessionId: options.resumeSessionId ?? "baseline-session", agent: "fake-agent", resumed: !!options.resumeSessionId,
      system: false, alive: () => alive, close: () => { alive = false; }, discard: async () => {},
      steer: async () => "unsupported",
      prompt: async () => ({ text: "演示回答。", agent: "fake-agent", stopReason: "end_turn" }),
    };
    return handle;
  });
  vi.spyOn(dispatch, "runBackend").mockImplementation(async (_app, _profile, request: AgentRequest): Promise<AgentResult> => {
    boundary.receipts.push({ system: request.system ?? "", message: request.prompt, systemSent: true });
    return { text: "演示回答。", agent: "fake-agent", stopReason: "end_turn" };
  });
}

function put(file: string, text: string, at = FIXED_NOW) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text, "utf8");
  utimesSync(file, new Date(at), new Date(at));
}

/** Fixed data only; never opens the running service's library or invokes an installed model. */
async function seedDemo(app: App, branch: Branch) {
  const home = app.home;
  app.baseUrl = "http://127.0.0.1:1";
  app.config.timezone = "UTC";
  app.config.agents.restartHold.enabled = false;
  app.config.agents.ownSandbox.mode = "off";
  app.config.agents.routing.automatic = false;
  app.config.sessions.liveMinutes = 5;
  app.config.sessions.maxLive = 2;
  app.config.workState.inject = true;
  app.config.embeddings.provider = "none";
  app.config.agents.default = "baseline";
  app.config.agents.profiles = [agentProfileSchema.parse({ id: "baseline", transport: "acp", command: process.execPath,
    args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "thread", FAKE_PROMPT_LOG: join(home, "received.jsonl"), FAKE_THREAD_SAY: "正在核对项目 A。" } })];
  await updateUser(app, "owner", { name: "示例用户" });
  await createUser(app, { id: "demo-member", name: "示例成员", role: "member" });
  mkdirSync(join(home, "project-a"));
  const project = await createSpace(app, { id: "project-a", name: "项目 A", kind: "project", rootPath: join(home, "project-a") });
  await addMember(app, project.id, "demo-member", "editor");
  await updateSpace(app, project.id, { settings: { skills: ["project-check"] } });
  put(join(app.libraryDir, project.id, "SPACE.md"), "# 项目 A\n\n核对配送改造的规则和验收材料。\n");
  put(join(app.libraryDir, "_skills", "project-check", "SKILL.md"), "---\nname: project-check\ndescription: 核对项目 A 的规则和验收依据\nstatus: active\n---\n\n先读验收材料，再逐项核对。\n");
  put(join(app.libraryDir, "_skills", "delivery-check", "SKILL.md"), "---\nname: delivery-check\ndescription: 核对配送时限和费用\nstatus: active\n---\n\n逐项核对配送时限。\n");
  put(join(app.libraryDir, "_users", "owner", "skills", "own-check", "SKILL.md"), "---\nname: own-check\ndescription: 为示例用户检查材料出处\nstatus: active\n---\n\n给结论贴原文出处。\n");
  put(join(app.libraryDir, "_agents", "demo-checker.md"), "---\nname: demo-checker\ndescription: 核对项目 A 的验收\nstatus: active\ntools: [search, read_source, read_skill, recall]\ninstructions: 用项目 A 的验收规则核对，并引用原文。\n---\n\n核对配送验收，结论附依据。\n");
  forgetSkillCache();
  await writePage(app, "personal", "state/work", { meta: { title: "工作近况" }, body: "## 摘要\n\n项目 A 正在核对配送规则，下一步完成验收。\n" }, { commit: false, actor: "user" });
  utimesSync(join(app.libraryDir, "personal", "wiki", "state", "work.md"), new Date(FIXED_NOW), new Date(FIXED_NOW));
  // A note gives the demonstration library a real source as well as derived knowledge.
  const { upsertSource } = await import("../../../src/context/sources/store.ts");
  await upsertSource(app, { spaceId: project.id, kind: "note", uri: "note/project-a", title: "配送验收笔记", text: "项目 A 的普通配送须在七天内送达。" });
  const memory = async (kind: "preference" | "experience" | "fact", content: string, userId: string, agent?: string, index = 0) => {
    const m = await remember(app, { spaceId: project.id, kind, subject: "配送验收", content, userId, agent, createdBy: "user", folder: agent ? "验收/规则" : "" });
    await run(app.db, "update memories set updated_at=? where id=?", new Date(Date.parse(FIXED_NOW) - index * 1000).toISOString(), m.id);
  };
  await memory("preference", "先给结论，再列出原文依据。", "owner");
  await memory("preference", "检查结果按验收项逐条写。", "demo-member");
  const count = branch.includes("experience-over-threshold") ? 13 : 2;
  for (let i = 0; i < count; i++) await memory("experience", `配送规则 ${i + 1}：验收时先核对生效日期。`, "owner", "assistant", i);
  await memory("experience", "核对配送验收时先读规则正文。", "owner", "demo-checker");
  await memory("fact", "项目 A 的普通配送时限为七天。", "owner");
  await memory("experience", "配送验收先按订单类型分组。", "owner");
  const item = await upsertItem(app, undefined, { title: "项目 A 配送验收", kind: "line", spaceId: project.id, userId: "owner" }, "user");
  const vectors = branch === "with-vectors" || branch === "task-with-vectors";
  // Fixed vectors leave all retrieval/threshold code in place; no local model is loaded.
  if (vectors) {
    app.config.embeddings.provider = "local";
    app.config.embeddings.model = "prompt-baseline";
  }
  setEmbedderForTests(vectors ? { id: "local:prompt-baseline", embed: async (texts: string[]) => texts.map(() => new Float32Array([1, 0, 0, 0])) } : null);
  if (vectors) {
    await embedPendingRows(app);
    // Only the memories keep theirs: a page that has one is offered with the message if it is found within four seconds
    // (kernel/agent/session/leads.ts), and the sample would depend on how busy the machine is.
    await run(app.db, "update search_rows set embedding=null where kind<>'memory'");
    await prepareSkillVectors(app);
  }
  return item;
}

/** Replace only the temporary data root (including its platform-specific separators), never whitespace. */
export function portableText(text: string, home: string) {
  for (const root of new Set([home, resolve(home), home.replaceAll("\\", "/")])) {
    text = text.split(root).join("<DATA_DIR>");
  }
  // The suffix belongs to that same root; preserve ordinary backslashes elsewhere in the prompt.
  return text.replace(/<DATA_DIR>(?:[\\/][^\s`）)]+)*/g, path => path.replaceAll("\\", "/"));
}

async function runContext(app: App, threadId: string, userId: string, messageId: string, focus?: string, denyTools?: string[]): Promise<RunContext> {
  const r = await createRun(app, { userId, kind: "ask", title: "核对配送验收", spaceId: "project-a", lane: threadId,
    input: { conversationId: threadId, messageIds: [messageId], ...(focus ? { itemId: focus } : {}), ...(denyTools ? { denyTools } : {}) } });
  await run(app.db, "update runs set status='running',started_at=? where id=?", FIXED_NOW, r.id);
  return { app, run: await getRun(app, r.id), signal: new AbortController().signal,
    event: (type, data) => dbLater(async () => {
      if (type === "prompt") {
        const d = data as { texts: { system?: string; message: string }; systemSent: boolean };
        boundary.receipts.push({ system: d.texts.system ?? "", message: d.texts.message, systemSent: d.systemSent });
      }
      await addRunEvent(app, r.id, type, data);
    }), output: data => setRunOutput(app, r.id, data) };
}

/** The legacy generator: prepareRun is reached through runRole or threadTurn, never reimplemented here. */
export async function generatePrompt(branch: Branch, real = false) {
  const previousTz = process.env.TZ;
  process.env.TZ = "UTC";
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(FIXED_NOW));
  boundary.nextId = 0;
  boundary.real = real;
  boundary.receipts = [];
  await stubAgentBoundary();
  const home = mkdtempSync(join(tmpdir(), "omem-prompt-baseline-"));
  const app = await testApp(home);
  let server: FastifyInstance | undefined;
  try {
    const item = await seedDemo(app, branch);
    if (real) {
      const { startServer } = await import("../../../src/app/http/server.ts");
      server = await startServer(app, { port: 0, quiet: true });
    }
    if (["board", "shadow", "replay", "guest-role"].includes(branch) || branch.startsWith("task-")) {
      await runRole(app, { role: branch === "guest-role" ? "guest" : branch === "task-ingest" ? "ingest" : "assistant", userId: "owner", spaceId: "project-a", runId: null, profileId: "baseline", task: "核对项目 A 的配送验收。",
        ...(branch === "task-ingest" ? { scene: { kind: "ingest" as const, chat: false }, denyTools: ["classify_source", "list_spaces"] } : {}),
        ...(branch === "board" ? { boardAccess: "read" as const } : {}),
        ...(branch === "shadow" ? { shadow: { parentRunId: null } } : {}),
        ...(branch === "replay" ? { replay: { view: { asOf: FIXED_NOW }, tools: ["search", "read_source", "read_skill", "recall"] } } : {}) });
    } else {
      const userId = branch === "member" ? "demo-member" : "owner";
      const t = await createThread(app, { id: "baseline-thread", userId, spaceId: "project-a", channel: "web", title: "项目 A 配送验收",
        settings: { profile: "baseline", ...(branch === "with-profile" ? { spec: "demo-checker" } : {}) } });
      let turnNumber = 0;
      const turn = async (text: string) => {
        const id = await addMessage(app, t.id, "user", text, null, { userId, ...(branch === "with-focus" ? { itemId: item.id } : {}), ...(branch === "guest" ? { asker: "示例访客", larkSenderId: "demo-guest" } : {}) });
        const m = (await threadMessages(app, t.id, { limit: 1 })).find(m => m.id === id)!;
        const ctx = await runContext(app, t.id, userId, m.id, branch === "with-focus" ? item.id : undefined,
          branch === "scene-capability-changed" && turnNumber++ === 0 ? ["remember", "supersede"] : undefined);
        const result = await threadTurn(ctx, t.id, [m], userId);
        await run(app.db, "update runs set status='done',finished_at=? where id=?", FIXED_NOW, ctx.run.id);
        return result;
      };
      await turn("核对项目 A 的配送验收。");
      if (["session-continue", "session-rebuild", "work-state-updated", "scene-capability-changed"].includes(branch)) {
        vi.setSystemTime(new Date(Date.parse(FIXED_NOW) + 60_000));
        await addMessage(app, t.id, "assistant", "规则已经核对。", null, { userId });
        if (branch === "session-rebuild") {
          await releaseAll();
          await updateThread(app, t.id, { agentSession: null, agentTurns: 0, summary: "项目 A 的配送规则已经核对，正在准备验收。", summaryAt: FIXED_NOW });
          // Rebuild at the configured limit also discards per-person session state.
          app.config.sessions.maxTurns = 1;
        }
        if (branch === "work-state-updated") {
          await writePage(app, "personal", "state/work", { meta: { title: "工作近况" }, body: "## 摘要\n\n项目 A 已完成规则核对，开始逐项验收。\n" }, { base: pageBase(app, "personal", "state/work"), commit: false, actor: "user" });
          const at = new Date(Date.parse(FIXED_NOW) + 60_000);
          utimesSync(join(app.libraryDir, "personal", "wiki", "state", "work.md"), at, at);
        }
        await turn("接着核对下一项配送验收。");
      }
    }
    const receipts = boundary.receipts.map(r => ({ ...r, system: portableText(r.system, home), message: portableText(r.message, home) }));
    const received = real ? readFileSync(join(home, "received.jsonl"), "utf8").trimEnd().split("\n").map(line => portableText(JSON.parse(line) as string, home)) : [];
    const writes = real ? (await all<{ data: string }>(app.db, "select data from run_events where type='tool-write' order by seq limit 20")).map(r => JSON.parse(r.data) as { name: string }) : [];
    return { receipts, received, writes };
  } finally {
    await releaseAll();
    await server?.close();
    closeReadProcess(app);
    setEmbedderForTests(null);
    app.db.close();
    // Windows: the agent process may still hold a file for a moment after the session is released.
    try { rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* the test temp root is removed at exit */ }
    boundary.real = false;
    vi.restoreAllMocks();
    vi.useRealTimers();
    if (previousTz === undefined) delete process.env.TZ; else process.env.TZ = previousTz;
  }
}
