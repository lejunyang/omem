import { seqSome } from "../../core/seq.ts";
import { once } from "node:events";
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readSync, rmSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { audit } from "../../kernel/identity/permissions.ts";
import type { App } from "../../core/app.ts";
import { all, one, run, dbTurn, dbStart, dbLater, dbEvent, dbAfter } from "../../core/db.ts";
import { activeUser, findUser, nameForOthers, OWNER, userName } from "../../core/users.ts";
import { HttpError, json, newId, now, truncate } from "../../core/util.ts";
import { accountHome } from "../../kernel/agent/accounts/accounts.ts";
import { cancelAsk, conversationOfRun, createAsk, getAsk, registerAskHandler, setAskResult, type Ask } from "../../kernel/asks/asks.ts";
import { findMember, gateOperation, type Decision } from "../../kernel/agent/commands/command-gate.ts";
import { threadLine } from "../../kernel/agent/credentials/credential-confirm.ts";
import { closeDesktopExecutor, desktopViewer } from "../../kernel/agent/commands/desktop-executor.ts";
import { browserRuleWatch, parsedBody, type HttpGateRequest, type HttpWatch } from "../../kernel/agent/commands/http-gate.ts";
import { digest, operationWho, ruleApplies } from "../../kernel/agent/commands/operation-policy.ts";
import { canonical, under } from "../../kernel/agent/sandbox/own-sandbox.ts";
import { rootRun } from "../../loops/chat/progress-runs.ts";
import { addRunEvent, stopRequested } from "../../kernel/agent/run/runs.ts";
import { findThread } from "../../kernel/agent/session/threads.ts";
import { onToolTokenRevoked, toolContextForToken } from "../../agents/tools.ts";
import type { ToolContext } from "../../kernel/tools/context.ts";
import { checkName, clearStaleLock, profileBusy, resolveName } from "./profiles.ts";
import { closeSession, lentSessions, openProfiles } from "./sessions.ts";

/**
 * Lending a browser profile for one run (docs/v2/adapters/remote.md “借用别人的浏览器资料”). A run that needs a site
 * someone else is logged in to asks that person (borrow_browser_profile); they answer on a card only they can
 * answer: not at all, read-only, writable with each write asked, or writable for the run. Approved, the run's
 * desktop executor mounts that one profile directory at `LENT_ROOT/<alias>` (desktop-executor.ts), inside the
 * sandbox's own mount namespace only. Requests from that browser are judged as its owner's (http-gate.ts,
 * told apart by the browser's own DevTools identity, which aad sends as `session`); the run's own browsers are
 * judged as before. The lend ends with the run (its token revoked, the run finished, the owner taking it back
 * on the 远程 page): the executor closes its browsers, which writes the logins back, and the owner hears how
 * it went. Lends live in this process only: after a restart none is active and the owner is told.
 */

export type LendMode = "read" | "ask" | "write";
const HANDLER = "browser-lend";
const TIMEOUT_MS = 600_000;
/** How long the tool waits for the owner's answer before telling the agent to come back. */
let WAIT_MS = 90_000;
/** Where a lent profile shows inside the executor: its private /tmp, never a path on this machine. */
export const LENT_ROOT = "/tmp/.omem-lent";
/** Names lent profiles open under; browser.mjs refuses to create one, so an ended lend never becomes an empty profile. */
export const LENT_PREFIX = "借-";
const MODE_LABEL: Record<LendMode, string> = { read: "只读借出", ask: "可写，写请求逐条问我", write: "可写，这次运行一律放行" };
const CHOICES: (LendMode | null)[] = [null, "read", "ask", "write"];
const OPTIONS = ["不借", MODE_LABEL.read, MODE_LABEL.ask, MODE_LABEL.write].map(label => ({ label }));
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export type Lend = {
  id: string; askId: string; token: string; runId: string; borrower: string; lender: string;
  /** The owner's profile as named in their root, and its real directory on this machine. */
  profile: string; dir: string;
  /** What the run opens it as: `aad omem-browser open <alias>`. */
  alias: string;
  mode: LendMode;
  /** "逐条问我" answered with 这次运行里一律放行: no more cards for this lend. */
  runWide: boolean;
  startedAt: number;
  /** The DevTools identity of the browser on the profile now (aad's `session`), and ones known to be other browsers. */
  identity?: string; others: Set<string>;
  allowed: number; denied: number;
  ended: boolean;
  /** The run's executor was running when it was lent: its browsers closed with it. */
  reopened: boolean;
  cleanup: (() => void)[];
};
type BorrowRequest = { app: App; key: string; token: string; runId: string; borrower: string; lender: string; profile: string; dir: string };

type Pending = BorrowRequest & { finished: AbortSignal; cleanup: () => void; invalid?: string };
const opening = new Map<string, { token: string; card: Promise<Ask | string> }>();
const lends = new Map<string, Lend>();
const pending = new Map<string, Pending>();
const listening = new WeakSet<App>();

const person = async (app: App, id: string) => id === OWNER || activeUser(await findUser(app, id));

// ---------------------------------------------------------------------------------------------- where

/**
 * The owner's profile directory, real path only. A member's profiles are where his runs keep them (his account
 * HOME when he has one) or where the 远程 page keeps them (`remote/profiles/@<id>`); the owner's in `remote/profiles`.
 */
export function lenderProfile(app: App, lender: string, name: string): { dir: string; name: string } | null {
  checkName(name);
  const home = canonical(app.home);
  const roots: string[] = [];
  if (lender === OWNER) roots.push(join(home, "remote", "profiles"));
  else {
    const account = accountHome(app, lender);
    if (existsSync(account)) {
      const expected = join(home, "accounts", lender, "home");
      if (canonical(account) !== expected) throw new HttpError(409, "成员的账号目录含符号链接，借不了");
      roots.push(join(expected, ".omem", "remote", "profiles"));
    }
    roots.push(join(home, "remote", "profiles", "@" + lender));
  }
  for (const root of roots) {
    if (!existsSync(root)) continue;
    if (canonical(root) !== root) throw new HttpError(409, "资料目录含符号链接，借不了");
    const current = resolveName(root, name);
    checkName(current);
    const dir = join(root, current);
    const st = lstatSync(dir, { throwIfNoEntry: false });
    if (!st) continue;
    if (!st.isDirectory() || canonical(dir) !== dir) throw new HttpError(409, "这份资料不是普通目录，借不了");
    return { dir, name: current };
  }
  return null;
}

/** The lend holding this directory now, if any. */
export const lendOfDir = (dir: string) => [...lends.values()].find(l => !l.ended && l.dir === dir);

/** Why the profile cannot be lent now: someone's browser has it, or another run borrowed it. */
async function whyBusy(app: App, lender: string, dir: string, name: string) {
  const lent = lendOfDir(dir);
  if (lent) return `它正借给${await nameForOthers(app, lent.borrower)}的一次运行`;
  // A browser in some run's desktop executor is out of reach of the port check: Chrome's own lock and the
  // processes holding the directory show it (a lock nobody holds is cleared here).
  const why = await profileBusy(dir, name, openProfiles(lender)) ?? await clearStaleLock(dir);
  return why ? `${await nameForOthers(app, lender)}那边${why}` : null;
}

// ---------------------------------------------------------------------------------------------- the run

/** The lends this token holds for the run it is on now. */
export async function lendsFor(ctx: Pick<ToolContext, "app" | "token" | "runId">): Promise<Lend[]> {
  if (!ctx.token || !ctx.runId) return [];
  const found = [...lends.values()].filter(l => !l.ended && l.token === ctx.token && l.runId === ctx.runId);
  // Someone disabled meanwhile: neither lends nor borrows any more.
  for (const l of found) if (!await person(ctx.app, l.lender) || !await person(ctx.app, l.borrower)) { await dbStart(() => endLend(ctx.app, l, "有一方的账号已停用")); }
  return found.filter(l => !l.ended);
}

/** What the executor mounts for this token: each lent profile, writable (Chrome writes its logins), at its alias. */
export async function lentMounts(app: App, token: string) {
  const ctx = await toolContextForToken(app, token);
  return ctx ? (await lendsFor({ app, token, runId: ctx.runId })).map(l => ({ source: l.dir, path: join(LENT_ROOT, l.alias), lend: l })) : [];
}

export const lendForAlias = async (ctx: Pick<ToolContext, "app" | "token" | "runId">, alias: string) => (await lendsFor(ctx)).find(l => l.alias === alias);

/**
 * An `aad omem-browser open <name>` the host refuses before Chrome starts: a lent name whose lend is not this
 * run's (an ended one would make an empty profile), or one of the caller's own profiles lent out to someone else.
 */
export async function refusedOpen(ctx: ToolContext, args: string[]): Promise<string | null> {
  if (args[0] !== "omem-browser" || args[1] !== "open" || !args[2]) return null;
  const name = args[2];
  if (name.startsWith(LENT_PREFIX)) return await lendForAlias(ctx, name) ? null : `「${name}」是借来的资料名，借用只在批准的那次运行里有效，现在没有借到它。要用别人的资料，先用 borrow_browser_profile 请资料的主人批准。`;
  if (!ctx.browserProfilesRoot || !/^[\p{L}\p{N}_-]{1,40}$/u.test(name)) return null;
  const dir = join(ctx.browserProfilesRoot, resolveName(ctx.browserProfilesRoot, name));
  const lent = lendOfDir(dir);
  return lent ? `资料「${name}」正借给${await nameForOthers(ctx.app, lent.borrower)}的一次运行，那次运行结束后才能再开（也可以在远程页收回）。` : null;
}

// ---------------------------------------------------------------------------------------------- asking

type AskRow = { id: string; status: string; user_id: string; choice: number | null; approved: number | null; context: string | null };

/** Asks of one handler, newest first; the context is read here, not in SQL (test/kernel/db/dialect/sql-inventory.test.ts). */
async function asksOf(app: App, handler: string, status: string, userId?: string, mentions = "") {
  // A JSON update may add whitespace. SQL only narrows the scan, the parsed fields decide.
  const rows = (await all<AskRow>(app.db, `select id, status, user_id, choice, approved, context from asks where status = ? and context like ? and context like ?
    order by coalesce(answered_at, created_at) desc`, status, `%"handler"%"${handler}"%`, `%${mentions.replace(/[%_\\]/g, "%")}%`))
    .filter(r => !userId || r.user_id === userId);
  return rows.map(r => ({ ...r, ctx: json<Record<string, unknown>>(r.context, {}) })).filter(r => r.ctx?.handler === handler);
}

async function patchAskContext(app: App, id: string, patch: Record<string, unknown>) {
  const r = await one<{ context: string | null }>(app.db, "select context from asks where id = ?", id);
  if (r) await run(app.db, "update asks set context = ? where id = ?", JSON.stringify({ ...(JSON.parse(r.context ?? "{}") as object), ...patch }), id);
}

function finishPending(id: string) {
  const req = pending.get(id);
  pending.delete(id);
  req?.cleanup();
}

async function cancelPending(id: string, why: string) {
  const req = pending.get(id);
  if (!req || req.invalid) return;
  req.invalid = why;
  try { await cancelAsk(req.app, id, why); }
  finally { finishPending(id); }
}

function registerPending(id: string, req: BorrowRequest, expiresAt: string) {
  watchRuns(req.app);
  const finished = new AbortController();
  const off = onToolTokenRevoked(req.token, () => cancelPending(id, "那次运行已经结束"));
  const timer = setTimeout(() => dbEvent(() => cancelPending(id, "主人没有回答，已过期")), Math.max(0, Date.parse(expiresAt) - Date.now())).unref();
  pending.set(id, { ...req, finished: finished.signal, cleanup: () => { clearTimeout(timer); off(); finished.abort(); } });
}

registerAskHandler(HANDLER, async (app, ask, context) => {
  try { await applyAnswer(app, ask, context); }
  finally { finishPending(ask.id); }
}, async (app, ask, context, by, answer) => {
  if (by !== ask.userId) throw new HttpError(403, "只有资料的主人能回答");
  if (String(context.expiresAt) <= now()) throw new HttpError(409, "借用请求已过期");
  if (answer.choice === null) throw new HttpError(400, "请选择借不借");
  if (!await person(app, String(context.lender)) || !await person(app, String(context.borrower))) throw new HttpError(409, "停用的用户不能借也不能被借");
});

async function applyAnswer(app: App, ask: Ask, context: Record<string, unknown>) {
  const req = pending.get(ask.id);
  const mode = CHOICES[ask.choice ?? 0] ?? null;
  await audit(app, ask.answeredBy ?? String(context.lender), "browser.lend.answer", String(context.profile), {
    askId: ask.id, runId: context.runId, borrower: context.borrower, lender: context.lender, mode: mode ?? "refused" });
  if (mode) {
    if (!req) await setAskResult(app, ask.id, "这次运行已经结束（或服务重启过），没有借出");
    else {
      try { await activate(app, req, mode, ask.id); }
      catch (e) {
        await setAskResult(app, ask.id, "没有借出：" + (e as Error).message);
        await addRunEvent(app, req.runId, "status", { text: `${await nameForOthers(app, req.lender)} 同意了借出「${req.profile}」，但没有借成：${(e as Error).message}`, askId: ask.id });
      }
    }
  } else if (req) await addRunEvent(app, req.runId, "status", { text: `${await nameForOthers(app, req.lender)} 没有借出浏览器资料「${req.profile}」`, askId: ask.id });
}

async function running(req: BorrowRequest) {
  const ctx = await toolContextForToken(req.app, req.token);
  return ctx?.runId === req.runId && ctx.userId === req.borrower && !stopRequested(req.runId) &&
    (await one<{ status: string }>(req.app.db, "select status from runs where id = ?", req.runId))?.status === "running";
}

async function activate(app: App, req: Pending, mode: LendMode, askId: string) {
  if (!await running(req)) throw new Error("那次运行已经结束");
  // Opened or lent meanwhile: still one browser at a time.
  const busy = await whyBusy(app, req.lender, req.dir, req.profile);
  if (busy) throw new Error(busy);
  if (!await person(app, req.lender) || !await person(app, req.borrower)) throw new Error("有一方的账号已停用");
  if (!await running(req) || req.invalid || pending.get(askId) !== req) throw new Error("那次运行已经结束");
  if (lenderProfile(app, req.lender, req.profile)?.dir !== req.dir) throw new Error("原来的资料目录已变更");
  if (lendOfDir(req.dir)) throw new Error("这份资料已经借给了别的运行");
  // No browser has it now (just checked): a port file left by an earlier one would make the gate ask a dead
  // port which browser is the lent one. From here the file is there only while the lent browser runs.
  rmSync(join(req.dir, "DevToolsActivePort"), { force: true });
  const lend: Lend = { id: newId("lend"), askId, token: req.token, runId: req.runId, borrower: req.borrower, lender: req.lender,
    profile: req.profile, dir: req.dir, alias: aliasFor(req.profile), mode, runWide: false, startedAt: Date.now(),
    others: new Set(), allowed: 0, denied: 0, ended: false, reopened: !!desktopViewer(req.token), cleanup: [] };
  lends.set(lend.id, lend);
  lend.cleanup.push(onToolTokenRevoked(req.token, () => dbLater(() => endLend(app, lend, "运行结束"))));
  // Mounts are made when the executor starts: one already running starts again on the next aad call.
  if (lend.reopened) closeDesktopExecutor(req.token);
  await patchAskContext(app, askId, { lendId: lend.id, activatedAt: now() });
  await audit(app, req.lender, "browser.lend.start", req.profile, { lendId: lend.id, askId, runId: req.runId, borrower: req.borrower, mode, alias: lend.alias });
  await addRunEvent(app, req.runId, "status", { text: `借到${await nameForOthers(app, req.lender)}的浏览器资料「${req.profile}」（${MODE_LABEL[mode]}），只在这次运行里用`, lendId: lend.id, askId });
  await setAskResult(app, askId, `已借给${await nameForOthers(app, req.borrower)}的这次运行（${MODE_LABEL[mode]}），运行结束时收回；远程页上可以看到并收回`);
}

function aliasFor(profile: string) {
  for (;;) {
    const alias = `${LENT_PREFIX}${[...profile].slice(0, 30).join("")}-${newId("").slice(-4).replace(/[^\p{L}\p{N}]/gu, "x")}`;
    if (![...lends.values()].some(l => l.alias === alias)) return alias;
  }
}

function watchRuns(app: App) {
  if (listening.has(app)) return;
  listening.add(app);
  app.events.on("outlet-close", (ask: Ask) => {
    if (ask.handler === HANDLER && ask.status === "cancelled") finishPending(ask.id);
  });
  app.events.on("event", (e: { type?: string; runId?: string; status?: string }) => {
    if (e.type !== "run" || !e.runId || !["done", "failed", "cancelled"].includes(e.status ?? "")) return;
    for (const [id, req] of pending) if (req.app === app && req.runId === e.runId) dbLater(() => cancelPending(id, "那次运行已经结束"));
    for (const l of [...lends.values()]) if (l.runId === e.runId && !l.ended) dbLater(() => endLend(app, l, "运行结束"));
  });
}

const modeHint = (mode: LendMode, lender: string) => mode === "read"
  ? `只读：这个浏览器里的写请求（GET、HEAD、OPTIONS 以外）一律拒绝，页面请求会失败，aad 的结果里会说“借来的资料是只读的”`
  : mode === "ask" ? `可写，但每个写请求都要${lender}在审批卡上批准（他可以选这次运行里一律放行）；请求被拦下时按 aad 结果里的提示等批准后重做那一步`
  : `可写：写请求直接发出`;

async function lendText(app: App, lend: Lend) {
  const lender = await nameForOthers(app, lend.lender);
  if (lend.ended) return "这次浏览器资料借用已经结束。";
  return `${lender}把浏览器资料「${lend.profile}」借给了这次运行（${MODE_LABEL[lend.mode]}）。用 \`aad omem-browser open ${lend.alias} [--url 网址]\` 打开它（只在这次运行里有效，不要按${lender}的资料名直接打开，那会新建一份空资料）。${modeHint(lend.mode, lender)}；${lender}自己的操作规则照样生效，审批发给${lender}。出网仍按这一轮的规则。运行结束时浏览器会关掉，登录写回${lender}的资料。${lend.reopened ? "本轮之前开的浏览器已经随执行器关掉，要用的话重新打开。" : ""}`;
}

type BorrowArgs = { owner: string; profile: string; reason: string; sites: string[]; access?: "read" | "write" };

/** borrow_browser_profile. */
export async function borrowProfile(ctx: ToolContext, a: BorrowArgs) {
  const { app } = ctx;
  if (!ctx.runId || !ctx.token || !ctx.commandSandbox || !ctx.browserProfilesRoot)
    throw new HttpError(409, "这次运行没有沙箱里的桌面执行器，借不了浏览器资料");
  const borrower = ctx.userId;
  if (!await person(app, borrower)) throw new HttpError(403, "停用的用户不能借用");
  const lender = await findMember(app, a.owner);
  if (!lender) throw new HttpError(404, `找不到「${a.owner}」这个人（写名字、邮箱或成员 id；omem 的主人写“本人”）`);
  if (!await person(app, lender)) throw new HttpError(409, `${await userName(app, lender)} 的账号已停用，不能借出`);
  if (lender === borrower) return `「${a.profile}」是你自己的资料，不用借：直接 \`aad omem-browser open ${a.profile}\`。`;
  const found = lenderProfile(app, lender, a.profile);
  const lenderName = await nameForOthers(app, lender);
  if (!found) return `${lenderName}没有叫「${a.profile}」的浏览器资料。问清楚资料名再借，不要自己新建同名资料。`;
  // The executor mounts a lent profile apart from everything this run may write; one inside those is refused there.
  const writable = [ctx.browserProfilesRoot, ...(ctx.commandSandbox.own?.plan.rw ?? ctx.commandSandbox.workspace.rw)];
  if (writable.some(root => under(found.dir, canonical(root)) || under(canonical(root), found.dir)))
    return `${lenderName}的「${found.name}」在这次运行本来就能写的目录里，借用不了（单独挂进来会和它冲突）。请${lenderName}来做这一步。`;
  // Only coalesce the work of opening a card. Each tool call has its own wait, even after a previous timeout.
  const key = digest([ctx.runId, lender, found.dir]);
  const req = { app, key, token: ctx.token, runId: ctx.runId, borrower, lender, profile: found.name, dir: found.dir };
  let start = opening.get(key);
  if (!start) {
    start = { token: ctx.token, card: openCard(req, a, lenderName).finally(() => opening.delete(key)) };
    opening.set(key, start);
  }
  if (start.token !== ctx.token) return "这次运行已有另一个执行器正在请求借用这份资料。";
  const card = await start.card;
  if (typeof card === "string") return card;
  // An answer can be saved before activation. Wait for activation or cancellation, including a token
  // revoked after the answer was saved. A caller timing out leaves the card open for the next call.
  const waiting = pending.get(card.id);
  if (waiting) await once(AbortSignal.any([waiting.finished, AbortSignal.timeout(WAIT_MS)]), "abort");
  return answerText(app, ctx, await getAsk(app, card.id), lenderName, found.name);
}

async function openCard(req: BorrowRequest, a: BorrowArgs, lenderName: string): Promise<Ask | string> {
  const { app, runId, borrower, lender, dir, profile, key: lendKey } = req;
  if (!await running(req)) return "这次运行已经结束，借用请求已作废。";
  const prior = [...pending].find(([, p]) => p.app === app && p.key === lendKey);
  if (prior) return prior[1].token === req.token ? getAsk(app, prior[0]) : "这次运行已有另一个执行器正在请求借用这份资料。";
  const mine = (await lendsFor(req)).find(l => l.dir === dir);
  if (mine) return lendText(app, mine);
  const busy = await whyBusy(app, lender, dir, profile);
  if (busy) return `现在借不了${lenderName}的「${profile}」：${busy}。同一份资料同一时间只能有一个浏览器在用，过一会儿再试，或请${lenderName}先关掉。`;
  // Said no in this run already: no second card for the same thing.
  const refused = (await asksOf(app, HANDLER, "answered", lender)).find(r => r.ctx.lendKey === lendKey && !r.choice);
  if (refused) return getAsk(app, refused.id);
  const waiting = (await asksOf(app, HANDLER, "pending", lender)).find(r => r.ctx.lendKey === lendKey);
  if (waiting) await cancelAsk(app, waiting.id, "借用请求已作废");
  const title = (await one<{ title: string }>(app.db, "select title from runs where id = ?", runId))?.title ?? "";
  const conversation = await conversationOfRun(app, runId) ?? await conversationOfRun(app, await rootRun(app, runId, { user: OWNER }) ?? null);
  const thread = conversation ? await findThread(app, conversation) : null;
  const expiresAt = new Date(Date.now() + TIMEOUT_MS).toISOString();
  const sites = a.sites.map(s => truncate(s.trim(), 200)).filter(Boolean).slice(0, 10);
  const borrowerName = await nameForOthers(app, borrower);
  let registered: string | undefined;
  try {
    const ask = await createAsk(app, { runId: null, userId: lender, allowText: false, options: OPTIONS,
      question: `${borrowerName}想在一次运行里借用你的浏览器资料「${profile}」，用你在里面的登录。只借这一次运行，运行结束就收回、关掉浏览器。\n任务：${title}${threadLine(thread)}\n资料：${profile}\n要去的网站：${sites.join("、") || "（没写）"}\n想要：${a.access === "write" ? "可写" : "只读"}\n为什么（Agent 填写）：${truncate(a.reason, 600)}\n\n只读：写请求一律拒绝。逐条问我：每个写请求发卡给你批。不管选哪种，你自己的操作规则照样生效。`,
      ui: { head: { title: `把浏览器资料「${profile}」借给${borrowerName}这一次运行？`, tag: { text: "10 分钟内有效", tone: "warning" } } },
      context: { handler: HANDLER, lendKey, runId, borrower, lender, profile, sites, expiresAt } }, id => {
      registered = id;
      registerPending(id, req, expiresAt);
    });
    const id = ask.id;
    // A revocation can predate registration or happen while the insert is still in flight.
    if (!await running(req)) {
      finishPending(id);
      await cancelAsk(app, id, "那次运行已经结束");
      return "这次运行已经结束，借用请求已作废。";
    }
    await audit(app, borrower, "browser.lend.ask", profile, { askId: id, runId, lender, sites, access: a.access ?? "read" });
    await addRunEvent(app, runId, "status", { text: `已请${lenderName}批准借用浏览器资料「${profile}」（10 分钟内有效）`, askId: id });
    if (thread && pending.has(id)) void import("../../kernel/agent/session/inbox.ts").then(({ deliverToThread }) =>
      dbAfter(() => deliverToThread(app, thread.id, `已请${lenderName}批准借用浏览器资料「${profile}」，等他答复（10 分钟内）。`))).catch(() => {});
    return ask;
  } catch (error) {
    if (registered) await cancelPending(registered, "借用请求未能送达");
    throw error;
  }
}

async function answerText(app: App, ctx: ToolContext, ask: Ask, lenderName: string, profile: string) {
  if (ask.status === "pending" || pending.has(ask.id))
    return `还在等${lenderName}批准（卡片 10 分钟内有效）。先做别的；过一会儿用同样的参数再调用一次 borrow_browser_profile，会接着等这张卡，不会再发一张。不要按${lenderName}的资料名直接打开，那会新建一份空资料。`;
  if (ask.status === "cancelled") return `借用请求已作废（${ask.result ?? "已取消"}）。请确认任务仍在进行，或请${lenderName}来做这一步。`;
  const lend = (await lendsFor(ctx)).find(l => l.askId === ask.id);
  if (lend) return lendText(app, lend);
  if (!CHOICES[ask.choice ?? 0]) return `${lenderName}没有借出「${profile}」。不要换别的办法用他的登录；告诉提问的人这一步需要${lenderName}来做或另想办法。`;
  return `${lenderName}同意了，但没有借成：${ask.result ?? "运行已结束"}。`;
}

// ---------------------------------------------------------------------------------------------- ending

/** End a lend: the executor closes its browsers (Chrome writes the logins back), the owner hears how it went. */
export async function endLend(app: App, lend: Lend, why: string) {
  if (lend.ended) return;
  lend.ended = true;
  lends.delete(lend.id);
  for (const undo of lend.cleanup.splice(0)) undo();
  // The token may already be on the session's next run, whose executor never mounted this profile.
  const ctx = await toolContextForToken(app, lend.token);
  if (!ctx || ctx.runId === lend.runId) closeDesktopExecutor(lend.token);
  await Promise.all(lentSessions(lend.id).map(id => dbTurn(() => closeSession(app, id).catch(() => {}))));
  if (lend.mode === "ask") {
    const ruleId = lendRuleId(lend);
    for (const card of await asksOf(app, "command-gate", "pending", lend.lender, ruleId))
      if (card.ctx.ruleId === ruleId) await cancelAsk(app, card.id, "这次浏览器资料借用已经结束");
  }
  const minutes = Math.max(1, Math.round((Date.now() - lend.startedAt) / 60_000));
  const borrower = await nameForOthers(app, lend.borrower);
  const counts = `写请求放行 ${lend.allowed} 次、拒绝 ${lend.denied} 次`;
  await patchAskContext(app, lend.askId, { endedAt: now(), endedWhy: why });
  await audit(app, lend.lender, "browser.lend.end", lend.profile, { lendId: lend.id, runId: lend.runId, borrower: lend.borrower, mode: lend.mode, why, minutes, allowed: lend.allowed, denied: lend.denied });
  await addRunEvent(app, lend.runId, "status", { text: `借用的浏览器资料「${lend.profile}」已收回（${why}）`, lendId: lend.id });
  const { notify } = await import("../../kernel/asks/notify.ts");
  try {
    await notify(app, { userId: lend.lender, title: `借出结束：${borrower}借的浏览器资料「${lend.profile}」已收回`,
      body: `${borrower}的一次运行借了约 ${minutes} 分钟（${MODE_LABEL[lend.mode]}），${counts}。${why}。`, link: `#/runs/${lend.runId}`, urgency: "silent" });
  } catch (e) { console.warn(`[omem] 借出结束的通知没发出：${(e as Error).message}`); }
}

/** The owner takes it back on the 远程 page. */
export async function revokeLend(app: App, id: string, by: string) {
  const lend = lends.get(id);
  if (!lend || lend.ended) throw new HttpError(404, "借用已经结束");
  if (by !== lend.lender) throw new HttpError(403, "只有资料的主人能收回");
  await endLend(app, lend, `${by === OWNER ? await nameForOthers(app, by) : await userName(app, by)}在远程页收回了`);
}

export const lendById = (id: string) => lends.get(id);

/**
 * At start: nothing lent survives a restart (the runs and their executors are gone). Cards still waiting are
 * closed; a lend that was active is ended on its card, and its owner is told.
 */
export async function voidLendsAfterRestart(app: App) {
  for (const { id } of await asksOf(app, HANDLER, "pending"))
    if (!pending.has(id)) await cancelAsk(app, id, "服务重启，借用请求作废");
  const open = (await asksOf(app, HANDLER, "answered")).filter(r => r.ctx.activatedAt && !r.ctx.endedAt)
    .map(r => ({ id: r.id, user_id: r.user_id, profile: String(r.ctx.profile), borrower: String(r.ctx.borrower), run_id: String(r.ctx.runId), lendId: r.ctx.lendId as string | undefined }));
  for (const r of open) {
    if (r.lendId && lends.has(r.lendId)) continue;
    await patchAskContext(app, r.id, { endedAt: now(), endedWhy: "服务重启" });
    await audit(app, r.user_id, "browser.lend.end", r.profile, { askId: r.id, runId: r.run_id, borrower: r.borrower, why: "服务重启" });
    void import("../../kernel/asks/notify.ts").then(({ notify }) => dbAfter(async () => notify(app, { userId: r.user_id, urgency: "silent",
      title: `借出结束：浏览器资料「${r.profile}」已收回`, body: `omem 重启了，借给${await nameForOthers(app, r.borrower)}那次运行的借用已作废。` }))).catch(() => {});
  }
}

// ---------------------------------------------------------------------------------------------- requests

const writeWatch: HttpWatch = { host: null, methods: null };

/** What a run with lends asks its browsers to pause, beyond its own rules: the owners' rules, and every request while writes are held. */
export async function lendWatch(app: App, ctx: ToolContext, own: { revision: string; watch: HttpWatch[] }) {
  const lent = await lendsFor(ctx);
  if (!lent.length) return own;
  const watch = [...own.watch];
  const seen = new Set(watch.map(w => JSON.stringify(w)));
  const add = (w: HttpWatch) => { const k = JSON.stringify(w); if (!seen.has(k)) { seen.add(k); watch.push(w); } };
  const revisions: unknown[] = [own.revision];
  for (const l of lent) {
    const theirs = await lenderWatch(app, ctx, l);
    theirs.watch.forEach(add);
    const held = await holdsWrites(app, l);
    revisions.push(l.id, l.mode, held, theirs.revision);
    // aad can only name the methods to pause, not the ones to let by: everything, and the reads answered at once.
    if (held) add(writeWatch);
  }
  return { revision: digest(revisions).slice(0, 16), watch };
}

const lenderWho = async (ctx: ToolContext, l: Lend) => ({ ...await operationWho(ctx), member: l.lender });
const lenderWatch = async (app: App, ctx: ToolContext, l: Lend) => { const who = await lenderWho(ctx, l); return browserRuleWatch(app, r => ruleApplies(r, who)); };
const lendRuleId = (l: Lend) => `lend/${l.id}`;

async function holdsWrites(app: App, l: Lend) {
  if (l.mode === "read") return true;
  if (l.mode === "write" || l.runWide) return false;
  // The owner picked 这次运行里一律放行 on one of the cards (command-gate.ts keeps it as a run-wide grant).
  const ruleId = lendRuleId(l);
  const answered = await asksOf(app, "command-gate", "answered", l.lender, ruleId);
  if (l.runWide) return false; // A concurrent refresh already recorded the same answer.
  if (answered.some(r => r.approved === 1 && r.ctx.ruleId === ruleId && r.ctx.scope === "run")) {
    l.runWide = true;
    await audit(app, l.lender, "browser.lend.run-wide", l.profile, { lendId: l.id, runId: l.runId });
    return false;
  }
  return true;
}

/** The same test aad applies to a watch list (request_gate.rs `Scope::matches`). */
export function watched(watch: HttpWatch[], url: URL, method: string) {
  const host = url.hostname.replace(/\.$/, "").toLowerCase();
  return watch.some(w => (!w.methods || w.methods.includes(method)) && (!w.host || (() => {
    const pattern = w.host.replace(/\.$/, "").toLowerCase();
    return pattern.startsWith("*.") ? host.endsWith(pattern.slice(1)) && host.length > pattern.length - 1 : host === pattern;
  })()));
}

/** The browser on a lent profile now, by the identity aad puts in `session` (the last part of its DevTools browser URL). */
async function browserIdentity(l: Lend): Promise<string | null> {
  let port: number;
  try {
    const fd = openSync(join(l.dir, "DevToolsActivePort"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!fstatSync(fd).isFile()) return null;
      const buf = Buffer.alloc(256);
      port = Number(buf.toString("utf8", 0, readSync(fd, buf)).split("\n")[0]);
    } finally { closeSync(fd); }
  } catch { return null; }
  const viewer = desktopViewer(l.token);
  if (!viewer || !Number.isInteger(port) || port <= 0 || port > 65535) return null;
  try {
    const socketPath = await viewer.endpoint(port);
    const body = await new Promise<string>((ok, fail) => {
      const req = request({ socketPath, path: "/json/version", timeout: 2000 }, res => {
        let text = ""; res.setEncoding("utf8");
        res.on("data", (c: string) => { text += c; if (text.length > 65536) req.destroy(); }).on("end", () => ok(text)).on("error", fail);
      });
      req.on("timeout", () => req.destroy(new Error("timeout"))).on("error", fail).end();
    });
    const url = String((JSON.parse(body) as { webSocketDebuggerUrl?: string }).webSocketDebuggerUrl ?? "");
    return url.split("/").pop() || null;
  } catch { return null; }
}

const UNKNOWN = Symbol("unknown");

/**
 * Which lend a gate request's browser holds, if any. UNKNOWN: a lent browser is running (its port file is
 * there) but would not say who it is, so this request may be from it.
 */
async function lendOfSession(lent: Lend[], session: string): Promise<Lend | undefined | typeof UNKNOWN> {
  const known = lent.find(l => l.identity === session);
  if (known) return known;
  if (lent.every(l => l.others.has(session))) return undefined;
  let unknown = false;
  for (const l of lent) {
    const identity = await browserIdentity(l);
    if (!identity) { if (existsSync(join(l.dir, "DevToolsActivePort"))) unknown = true; continue; }
    if (identity !== l.identity) { l.identity = identity; l.others.clear(); }
    if (identity === session) return l;
    // Only once the lent browser's own identity is known: a browser still starting is never taken for another.
    l.others.add(session);
  }
  return unknown ? UNKNOWN : undefined;
}

/**
 * A gate request in a run that borrowed a profile. Returns null when it is no business of the lend: a request
 * from the run's own browser that its own rules watch, to be judged as always.
 */
export async function lendGate(app: App, ctx: ToolContext, req: HttpGateRequest, own: HttpWatch[]): Promise<Decision | null> {
  const lent = await lendsFor(ctx);
  if (!lent.length) return null;
  let url: URL;
  try { url = new URL(req.url); } catch { return null; }
  if (!/^https?:$/.test(url.protocol)) return null;
  const method = req.method.toUpperCase();
  const write = !SAFE_METHODS.has(method);
  const lend = req.session ? await lendOfSession(lent, req.session) : undefined;
  if (!req.session) {
    // An aad that does not say which browser asks: the lent one may be it, so its writes stay held.
    if (!write) return watched(own, url, method) ? null : { decision: "allow" };
    return { decision: "deny", message: "这一轮借了别人的浏览器资料，但请求没有说明来自哪个浏览器（aad 版本太旧），写请求没有发出。升级 aad 后再试。" };
  }
  if (lend === UNKNOWN) {
    // Never judged as the borrower's own when it may be the lent browser: what the owners would look at waits.
    if (write || await seqSome(lent, async l => watched((await lenderWatch(app, ctx, l)).watch, url, method)))
      return { decision: "deny", message: "这一轮借来的浏览器正在运行，但 omem 一时确认不了这个请求来自哪个浏览器，请求没有发出。稍等几秒重做这一步；一直这样就关掉借来的浏览器再打开。" };
    return watched(own, url, method) ? null : { decision: "allow" };
  }
  if (!lend) return watched(own, url, method) ? null : { decision: "allow" };
  const lenderName = await nameForOthers(app, lend.lender);
  const theirs = (await lenderWatch(app, ctx, lend)).watch;
  if (!write && !watched(theirs, url, method)) return { decision: "allow" };
  const line = `${method} ${url.host}${url.pathname}`;
  if (write && lend.mode === "read") {
    lend.denied++;
    await audit(app, lend.lender, "http.deny", truncate(line, 300), { kind: "http", source: "browser", member: lend.lender, runId: ctx.runId, borrower: lend.borrower, lendId: lend.id, reason: "lend-read-only" });
    return { decision: "deny", message: `借来的资料是只读的：${lenderName}只读借出「${lend.profile}」，这个写请求（${truncate(line, 200)}）没有发出。需要写就请${lenderName}重新借给你可写的，不要换别的办法绕过。` };
  }
  const ask = write && await holdsWrites(app, lend);
  const decision = await gateOperation(app, ctx, { kind: "http", source: "browser", method, url: url.href, body: parsedBody(req) },
    { page: [req.page?.title, req.page?.url].filter(Boolean).join(" · "),
      lend: { lender: lend.lender, ...(ask ? { ask: { ruleId: lendRuleId(lend), host: url.hostname, title: `借给${await nameForOthers(app, lend.borrower)}的浏览器资料「${lend.profile}」里的写请求` } } : {}) } }, req.session);
  if (decision.decision === "allow" && (!(await lendsFor(ctx)).includes(lend) || (await toolContextForToken(app, lend.token))?.runId !== lend.runId || stopRequested(lend.runId) || lend.ended))
    return { decision: "deny", message: "这次浏览器资料借用已经结束，请求没有发出。" };
  if (write) { if (decision.decision === "allow") lend.allowed++; else lend.denied++; }
  return decision;
}

/** Tests: how long the tool waits for an answer. */
export function setLendWaitForTests(ms: number) { WAIT_MS = ms; }

/** Tests: forget every lend, as a restarted omem would. */
export function forgetLendsForTests() {
  for (const l of lends.values()) for (const undo of l.cleanup.splice(0)) undo();
  lends.clear();
  for (const id of pending.keys()) finishPending(id);
}
