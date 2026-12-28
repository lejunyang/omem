import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { all, one, setKv, withinTx } from "../../../core/db.ts";
import { HttpError, json, now, sha256 } from "../../../core/util.ts";
import { addRunEvent, getRun, runUser, type Run } from "../../../kernel/agent/run/runs.ts";
import { createAsk, getAsk, registerAskHandler, type Ask } from "../../../kernel/asks/asks.ts";
import { audit } from "../../../kernel/identity/permissions.ts";
import { hostAccount, requireHostAccount } from "../../../kernel/identity/space-jobs.ts";
import { extensions } from "../../../kernel/modules/extension-points.ts";
import { installer } from "./project.ts";
import { jobTree, projectAt, type Work } from "./discovery.ts";
import { EnvironmentBlocked } from "./issues.ts";
import { commandOf, needSchema, setupSchema, specOf, type Need, type Setup } from "./recipe.ts";
import { environmentWaitView, waitingForEnvironment, wakeEnvironment } from "./wait.ts";

const intent = z.object({ tool: needSchema, setup: setupSchema.optional() }).strict();
type Intent = z.infer<typeof intent>;
const request = z.object({
  job: z.string(), person: z.string(), space: z.string(), project: z.string(), key: z.string(), intent,
});
type Request = z.infer<typeof request>;
type Decision = Request & { scope: "once" | "repository" | "all" | "deny"; ask: string; by: string; at: string; revoked?: string };
const digest = (value: Intent) => sha256(JSON.stringify(intent.parse(value)));
const pendingKey = (r: Request) => "coding.install.ask." + sha256(JSON.stringify([r.job, r.space, r.project, r.key]));
const decisionKey = (r: Request, scope: Decision["scope"]) => "coding.install.grant." + sha256(JSON.stringify([
  scope, scope === "all" ? null : r.space, ...(["once", "deny"].includes(scope) ? [r.job, r.project] : []), r.key,
]));
const read = async (app: App, key: string) => (await one<{ value: string }>(app.db, "select value from kv where key=?", key))?.value;

export async function decisions(app: App) {
  return (await all<{ value: string }>(app.db, "select value from kv where key like 'coding.install.grant.%'"))
    .map(row => json<Decision | null>(row.value, null)).filter((d): d is Decision => !!d && !d.revoked)
    .sort((a, b) => b.at.localeCompare(a.at));
}

export async function revokeDecision(app: App, by: string, ask: string) {
  await requireHostAccount(app, by);
  return withinTx(app.db, async () => {
    const entry = (await decisions(app)).find(d => d.ask === ask);
    if (!entry) throw new HttpError(404, "找不到这条安装决定。");
    await setKv(app.db, decisionKey(entry, entry.scope), JSON.stringify({ ...entry, revoked: now() }));
    await audit(app, by, "code.install.revoke", ask, { space: entry.space, scope: entry.scope });
    await addRunEvent(app, entry.job, "status", { phase: "environment", text: `已撤回 ${specOf(entry.intent.tool)} 的安装决定。` });
    return { ok: true };
  });
}

async function decision(app: App, r: Request) {
  for (const scope of ["deny", "once", "repository", "all"] as const) {
    const grant = json<Decision | null>(await read(app, decisionKey(r, scope)), null);
    if (grant && !grant.revoked && grant.scope === scope && grant.key === r.key && digest(grant.intent) === r.key &&
        (scope === "all" || grant.space === r.space) && (scope === "all" || scope === "repository" ||
          grant.person === r.person && grant.job === r.job && grant.project === r.project)) return grant;
  }
}

async function validate(app: App, r: Request) {
  const job = await getRun(app, r.job);
  if (!["running", "queued"].includes(job.status) || await runUser(app, r.job) !== r.person || r.key !== digest(r.intent))
    throw new HttpError(409, "这次安装申请已经失效。");
  const { tree, root } = await jobTree(app, job, r.space, r.person);
  const first = await getRun(app, root);
  if (first.output.appliedAt || first.output.discardedAt || first.output.supersededBy || (await projectAt(app, tree)).key !== r.project)
    throw new HttpError(409, "交办或项目安装要求已变化，请重新核对。");
}

export const installLabel = ({ tool, setup }: Intent) => [
  tool.kind === "plugin" ? `通过已信任的插件安装 ${specOf(tool)}` : tool.kind === "sdk" ? `用 osdk 安装 ${specOf(tool)}` : tool.kind === "npm" ? `安装 npm 包 ${specOf(tool).slice(4)}，提供命令 ${tool.name}` : `使用预装命令 ${tool.name}`,
  ...(setup ? [`在交办工作区执行 ${commandOf(setup)}`] : []),
].join("，");
const actions = ["once", "repository", "all", "deny"] as const;
const handler = "coding-install";

/** Tools and versions are host-validated values, never a command line or source URL from the model. */
export async function authorize(work: Work, project: string, tool: Need, setup?: Setup) {
  const { app, job, tree, phase } = work;
  const wanted = intent.parse({ tool, ...(setup && { setup }) });
  const r: Request = { job: job.id, person: await runUser(app, job.id), space: tree.space, project, key: digest(wanted), intent: wanted };
  await validate(app, r);
  const answer = await decision(app, r);
  if (answer?.scope === "deny") throw new EnvironmentBlocked(r.space, phase,
    { reason: "install", tool: tool.name, message: `主人没有允许${installLabel(wanted)}。可自行准备，或在环境设置中撤回决定后重试。` });
  if (answer) return answer;
  const { userId } = await hostAccount(app);
  const ask = await withinTx(app.db, async () => {
    const key = pendingKey(r), previous = await read(app, key);
    if (previous) {
      const old = await getAsk(app, previous);
      if (old.status === "pending") return old;
    }
    const entry = installer((await projectAt(app, tree)).configured);
    const command = entry?.name === tool.name ? entry.display : undefined;
    const question = [
      `**交办需要工具 · ${r.space}**`,
      `${installLabel(wanted)}。`,
      command && `随后按仓库设置执行 \`${command}\`，准备项目依赖。`,
      tool.kind === "npm" ? "从本机配置的包源装入独立目录，不执行工具包的安装脚本。准备依赖时，项目脚本在原交办环境运行。" :
        "仅用于交办。不改默认版本，不申请系统权限。",
      "仓库或全局授权也适用于有交办权限的成员。只复用同一工具、来源、版本要求和安装动作，可在编码环境设置中撤回。",
    ].filter(Boolean).join("\n\n");
    const [flowCard] = extensions("flowQuestionCard");
    const stageCard = userId === r.person && await flowCard?.(app, job, userId, "等你批准安装", question);
    const created = await createAsk(app, {
      userId, runId: null, conversationId: null, allowText: false,
      question: stageCard ? question : `${question}\n\n申请人 ${r.person}，运行 ${r.job}。`,
      options: ["只允许这次", "允许这个仓库", "允许所有仓库", "不允许"].map(label => ({ label })),
      context: { handler, request: r, blockingRunId: job.id, ...(stageCard && { stageCard }) },
    });
    await setKv(app.db, key, created.id);
    await audit(app, r.person, "code.install.request", job.id, { space: r.space, ask: created.id, intent: wanted });
    return created;
  });
  throw new EnvironmentBlocked(r.space, phase, { reason: "approval", approval: ask.id, tool: tool.name,
    ...(tool.kind !== "provided" && { version: tool.version }), message: `已请主人确认是否${installLabel(wanted)}。` });
}

/** Installation questions belong to the host account, including when a member's run is waiting. */
export async function installationBlocker(app: App, job: Run): Promise<{
  active?: boolean; askId?: string; message: string; link?: { text: string; path: string };
} | undefined> {
  if (job.kind === "code" && ["failed", "done"].includes(job.status)) {
    const retry = await one<{ id: string }>(app.db, `select id from runs where parent_id=? and kind in ('review','coding-check')
      and status in ('queued','running') order by created_at desc limit 1`, job.id);
    if (!retry) return;
    const child = await getRun(app, retry.id);
    if (child.input.codeRunId !== job.id || await runUser(app, child.id) !== await runUser(app, job.id)) return;
    const problem = await installationBlocker(app, child);
    return { active: true, message: "已接回原交办，正在等待检查或评审结果。", ...problem };
  }
  const view = await environmentWaitView(app, job);
  if (!view || view.wait.requestedAt) return;
  const { wait, ask } = view;
  if (ask) {
    if (ask.handler !== handler) return;
    const row = await one<{ context: string }>(app.db, "select context from asks where id=?", ask.id);
    const parsed = request.safeParse(json<{ request?: unknown }>(row?.context, {}).request);
    if (!parsed.success || parsed.data.job !== job.id || parsed.data.space !== wait.space ||
        await read(app, pendingKey(parsed.data)) !== ask.id) return;
    return { askId: ask.id, message: "等待 omem 主人批准安装。" };
  }
  const id = job.kind === "code" ? job.id : job.input.codeRunId;
  if (typeof id !== "string") return;
  return { message: wait.message, link: { text: "查看环境并继续原交办", path: `#/code/${encodeURIComponent(id)}` } };
}

async function guard(app: App, ask: Ask, context: Record<string, unknown>, by: string, answer: Ask) {
  await requireHostAccount(app, by);
  const r = request.parse(context.request);
  if (ask.userId !== by || answer.choice === null || !actions[answer.choice] || await read(app, pendingKey(r)) !== ask.id)
    throw new HttpError(409, "请由这台机器的主人在原安装申请中选择。");
  if (actions[answer.choice] !== "deny") await validate(app, r);
}

registerAskHandler(handler, async (app, ask, context) => {
  const r = request.parse(context.request);
  const wait = waitingForEnvironment(await getRun(app, r.job));
  if (wait?.approval === ask.id) {
    await wakeEnvironment(app, r.job, ask.userId, { key: wait.key }).catch(error => {
      if (!(error instanceof HttpError) || error.status !== 409) throw error;
    });
  }
}, guard, undefined, async (app, ask, context) => {
  const r = request.parse(context.request), scope = actions[ask.choice!];
  const grant: Decision = { ...r, scope, ask: ask.id, by: ask.userId, at: now() };
  await setKv(app.db, decisionKey(r, scope), JSON.stringify(grant));
  await audit(app, ask.userId, "code.install.decide", r.job, { space: r.space, ask: ask.id, scope, intent: r.intent });
  const text = scope === "deny" ? "主人拒绝了安装申请。" : `已批准${installLabel(r.intent)}。`;
  await addRunEvent(app, r.job, "status", { phase: "environment", text });
  return text;
});
