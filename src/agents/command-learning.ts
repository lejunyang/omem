import { existsSync, realpathSync } from "node:fs";
import { relative, resolve } from "node:path";
import type { App } from "../core/app.ts";
import { all, one, run, withinTx } from "../core/db.ts";
import { OWNER, nameForOthers } from "../core/users.ts";
import { HttpError, newId, now, truncate } from "../core/util.ts";
import { createAsk, registerAskHandler } from "./asks.ts";
import { applicationUrl } from "./credential-access.ts";
import { addRunEvent } from "./runs.ts";

/**
 * Learning from the agent's reports about failed commands (report_command_trouble): when what happened next
 * proves a report right, the decisive part of that output is kept as an example, and the next output of the
 * same shape from the same program is recognized without a report, as if the plugin had said so.
 *
 * - **A report** (no login, expired, no permission) the plugin's own code had no opinion on is kept pending for
 *   a day (`command_trouble_reports`), with the excerpt it rests on: what the agent quoted in `why` when that
 *   text is in the output, otherwise the last line that talks about logins or permissions; numbers, ids, links
 *   and quoted values are blanked out so the next one with other ids reads the same.
 * - **Proof**: no permission, when the same command (program and arguments) then succeeded on another login,
 *   or on the same login some time later (after applying); no login or expired, when the same login succeeded
 *   with it after the login was renewed. The same failure on the other login takes the report back. Sandbox and
 *   missing programs are decided from facts and never learned. Nothing from a guest's run.
 * - **Use** (`learnedTrouble`): a credential command's failure after the plugin's `outcome` hook said nothing
 *   (credential-outcome.ts), or a failure of another command the wrapper saw (command-trouble.ts). Never on an
 *   exit code 0. A learned "no permission" that the other login then answers the same way twice is put away.
 * - **The owner** sees them on the plugin's card (or 设置 → 安全 for other commands) and may delete one: it is
 *   kept as a tombstone, so the same evidence does not bring it back; a fresh one, a day later, may.
 * - **A plugin's rules**: with three or more examples its code does not cover, the owner is asked once whether
 *   an agent should change the plugin (a coding run on its source repository, reviewed as usual, never merged
 *   or reloaded by omem); for a plugin without a writable repository only the examples are given as text.
 */

export type LearnKind = "denied" | "expired" | "unauthenticated";
const KIND_TEXT: Record<LearnKind, string> = { denied: "没有权限", expired: "登录过期", unauthenticated: "没登录" };
const DAY = 86_400_000;
/** A login the person may renew in a minute or two; an application takes longer than a quick retry. */
const RENEW_MS = 60_000, APPLY_MS = 10 * 60_000;
/** Characters of meaning the excerpt needs once ids and generic words are taken out (a CJK character counts double). */
const MIN_MEANING = 12;
const PROPOSE_AT = 3;

type Example = {
  id: string; plugin: string; program: string; words: string; kind: LearnKind; pattern: string; excerpt: string; apply_prefix: string | null;
  run_id: string | null; evidence: string; created_at: string; confirmed_at: string; hits: number; last_hit_at: string | null;
  misses: number; disabled: number; disabled_at: string | null; covered_at: string | null; proposal_id: string | null;
};
type Pending = { id: string; plugin: string; program: string; words: string; kind: LearnKind; pattern: string; excerpt: string;
  apply_prefix: string | null; args_hash: string; holder: string; run_id: string | null; why: string; created_at: string };

// ------------------------------------------------------------------ excerpts

/** Numbers, hex ids, links and quoted values become placeholders; whitespace collapses; case is ignored. */
export function normalizeOutput(text: string) {
  return text
    .replace(/https?:\/\/[^\s"'`<>()（）[\]【】「」“”]+/gi, "<url>")
    .replace(/「[^」\n]{0,200}」|“[^”\n]{0,200}”|『[^』\n]{0,200}』/g, "<q>")
    // A quoted word that is a value (has digits or path-like marks, or is long), never a JSON key like "msg".
    .replace(/(["'`])([^"'`\s]{1,200})\1/g, (m, _q: string, v: string) => /[0-9/.:@\\-]/.test(v) || v.length > 24 ? "<q>" : m)
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<id>")
    .replace(/\b(?=[0-9a-f]*\d)[0-9a-f]{8,}\b/gi, "<id>")
    .replace(/\d+(?:\.\d+)*/g, "<n>")
    .replace(/\s+/g, " ").trim().toLowerCase();
}

const GENERIC = /\b(?:errors?|err|failed|failure|fail|exception|fatal|warning|warn|status|code|request|response|http|errno|message|msg|info|debug)\b|错误|失败|异常|报错|请求/gi;
/** How much an excerpt says beyond placeholders and words every failure has. */
export function meaning(pattern: string) {
  const rest = pattern.replace(/<(?:url|q|id|n)>/g, " ").replace(GENERIC, " ");
  let n = 0;
  for (const ch of rest) if (/\p{L}/u.test(ch)) n += /\p{Script=Han}/u.test(ch) ? 2 : 1;
  return n;
}

const KEYWORDS: Record<LearnKind, RegExp> = {
  denied: /permission|denied|forbidden|unauthori[sz]ed|not allowed|no access|access|权限|无权|拒绝|不允许/i,
  expired: /log ?in|sign ?in|token|session|expired?|credential|auth|登录|过期|令牌|授权|凭证|会话/i,
  unauthenticated: /log ?in|sign ?in|token|session|credential|auth|登录|令牌|授权|凭证|会话/i,
};

/** The longest stretch of `a` (at least `min` characters) that `b` contains verbatim. */
function longestCommon(a: string, b: string, min: number) {
  let best = "", prev = new Uint16Array(b.length + 1), cur = new Uint16Array(b.length + 1);
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      cur[j] = a[i - 1] === b[j - 1] ? Math.min(prev[j - 1] + 1, 65535) : 0;
      if (cur[j] > best.length) best = a.slice(i - cur[j], i);
    }
    [prev, cur] = [cur, prev];
    cur.fill(0);
  }
  return best.trim().length >= min ? best : "";
}

/**
 * The part of the output a report rests on: what the agent quoted from it (in `why`, verbatim), else the last line
 * that talks about logins or permissions. Null when what is left after blanking ids is too generic to recognize.
 */
export function decisiveExcerpt(output: string, why: string, kind: LearnKind): { excerpt: string; pattern: string } | null {
  const tail = output.slice(-8000);
  const quoted = [...why.matchAll(/[「“"'`『]([^「“"'`『」”』\n]{4,300})[」”"'`』]/g)].map(m => m[1]!.trim());
  let anchor = [...quoted, why.trim()].filter(q => q.length >= 6 && tail.includes(q)).sort((a, b) => b.length - a.length)[0]
    ?? longestCommon(why.slice(0, 300), tail, 8);
  const lines = tail.split("\n").map(l => l.trim()).filter(Boolean);
  if (anchor.includes("\n")) anchor = anchor.split("\n").map(l => l.trim()).sort((a, b) => b.length - a.length)[0] ?? "";
  if (anchor.trim().length < 6) anchor = [...lines].reverse().find(l => KEYWORDS[kind].test(l)) ?? "";
  if (!anchor.trim()) return null;
  const line = lines.find(l => l.includes(anchor.trim())) ?? anchor;
  const a = normalizeOutput(anchor), l = normalizeOutput(line);
  // A quote that cut a value in half reads differently from the whole line: then the whole line.
  for (const [text, pattern] of [[anchor, a], [line, l]] as const) {
    if (pattern.length > 400 || meaning(pattern) < MIN_MEANING || !l.includes(pattern) && pattern === a) continue;
    return { excerpt: truncate(text.trim(), 300), pattern };
  }
  return null;
}

/** Where the apply link was: its origin and path without the last segment (`https://h/apply/` of `https://h/apply/form?id=1`). */
export function linkPrefix(url: string | null | undefined) {
  if (!url || !URL.canParse(url)) return null;
  const u = new URL(url);
  return u.origin + u.pathname.replace(/[^/]*$/, "");
}
function linkIn(output: string, prefix: string | null) {
  if (!prefix) return null;
  for (const m of output.matchAll(/https?:\/\/[^\s"'`<>()（）[\]【】「」“”]+/gi)) {
    const url = m[0].replace(/[.,;，。；]+$/, "");
    if (url.startsWith(prefix)) return applicationUrl(url);
  }
  return null;
}

// ------------------------------------------------------------------ reports and proof

const guestRun = (app: App, runId: string | null | undefined) =>
  !!runId && !!one(app.db, "select 1 from runs where id = ? and (kind = 'guest' or json_extract(input, '$.role') = 'guest')", runId);
const ago = (iso: string) => Date.now() - Date.parse(iso);
function purge(app: App) {
  run(app.db, "delete from command_trouble_reports where created_at < ?", new Date(Date.now() - DAY).toISOString());
}

export type Report = {
  /** The credential kind (`<plugin>:<id>`), or "" for a command no credential plugin owns. */
  plugin: string; program: string; words: string; kind: LearnKind; argsHash: string; holder: string;
  runId: string; output: string; why: string; applyUrl?: string | null;
};

/** An agent's report the plugin had no opinion on: kept for a day, until what happens next proves or refutes it. */
export function rememberReport(app: App, r: Report) {
  if (guestRun(app, r.runId)) return;
  const found = decisiveExcerpt(r.output, r.why, r.kind);
  if (!found) return;
  purge(app);
  withinTx(app.db, () => {
    run(app.db, "delete from command_trouble_reports where plugin=? and program=? and args_hash=? and holder=? and kind=?", r.plugin, r.program, r.argsHash, r.holder, r.kind);
    run(app.db, `insert into command_trouble_reports(id,plugin,program,words,kind,pattern,excerpt,apply_prefix,args_hash,holder,run_id,why,created_at)
      values(?,?,?,?,?,?,?,?,?,?,?,?,?)`, newId("ctr"), r.plugin, r.program, truncate(r.words, 200), r.kind, found.pattern, found.excerpt,
      r.kind === "denied" ? linkPrefix(r.applyUrl) : null, r.argsHash, r.holder, r.runId, truncate(r.why, 600), now());
  });
}

type Seen = { plugin: string; program: string; argsHash: string; holder: string; runId: string };

/**
 * The same command succeeded: a pending "no permission" is proved by another login (or the same one after time
 * to apply); a pending "no login" or "expired" by the same login once it is usable again (`renewed`).
 */
export function commandSucceeded(app: App, s: Seen, renewed: (holder: string) => boolean) {
  if (guestRun(app, s.runId)) return;
  const pending = all<Pending>(app.db, "select * from command_trouble_reports where plugin=? and program=? and args_hash=? and created_at >= ?",
    s.plugin, s.program, s.argsHash, new Date(Date.now() - DAY).toISOString());
  for (const p of pending) {
    let evidence: string | null = null;
    if (p.kind === "denied") {
      if (p.holder !== s.holder) evidence = `${nameForOthers(app, p.holder)}的登录被拒后，同一条命令用${nameForOthers(app, s.holder)}的登录成功了`;
      else if (ago(p.created_at) >= APPLY_MS) evidence = `${nameForOthers(app, p.holder)}的登录被拒，过了一段时间（多半申请了权限）同一条命令成功了`;
    } else if (p.holder === s.holder && renewed(s.holder) && ago(p.created_at) >= RENEW_MS) {
      // A retry a moment later that works says the failure passed, not that a login was renewed.
      evidence = `${nameForOthers(app, p.holder)}重新登录后，同一条命令成功了`;
    }
    if (evidence) learn(app, p, `${p.why ? `助手：${p.why}；` : ""}${evidence}`, s.runId);
  }
}

/** The same command failed the same way on another login: a pending "no permission" was not about the login. */
export function commandFailedElsewhere(app: App, s: Seen, output: string) {
  const pending = all<Pending>(app.db, "select * from command_trouble_reports where plugin=? and program=? and args_hash=? and kind='denied' and holder != ?",
    s.plugin, s.program, s.argsHash, s.holder);
  if (!pending.length) return;
  const text = normalizeOutput(output);
  for (const p of pending) if (text.includes(p.pattern)) run(app.db, "delete from command_trouble_reports where id=?", p.id);
}

/** Keep a proved report as an example; a deleted one comes back only on fresh evidence, a day after it was deleted. */
export function learn(app: App, p: Omit<Pending, "id" | "args_hash" | "holder" | "why"> & { id?: string }, evidence: string, confirmedBy?: string) {
  const at = now();
  const learned = withinTx(app.db, () => {
    if (p.id) run(app.db, "delete from command_trouble_reports where id=?", p.id);
    const old = one<Example>(app.db, "select * from learned_command_troubles where plugin=? and program=? and kind=? and pattern=?", p.plugin, p.program, p.kind, p.pattern);
    if (old && !old.disabled) {
      run(app.db, "update learned_command_troubles set confirmed_at=?, evidence=? where id=?", at, truncate(evidence, 1000), old.id);
      return null;
    }
    if (old) {
      const fresh = Date.parse(p.created_at) > Date.parse(old.disabled_at ?? at) && ago(old.disabled_at ?? at) >= DAY;
      if (!fresh) return null;
      run(app.db, `update learned_command_troubles set disabled=0, disabled_at=null, disabled_why=null, misses=0, confirmed_at=?, evidence=?, excerpt=?, apply_prefix=?,
        run_id=?, words=? where id=?`, at, truncate(evidence, 1000), p.excerpt, p.apply_prefix, p.run_id, p.words, old.id);
      return old.id;
    }
    const id = newId("lct");
    run(app.db, `insert into learned_command_troubles(id,plugin,program,words,kind,pattern,excerpt,apply_prefix,run_id,evidence,created_at,confirmed_at)
      values(?,?,?,?,?,?,?,?,?,?,?,?)`, id, p.plugin, p.program, p.words, p.kind, p.pattern, p.excerpt, p.apply_prefix, p.run_id, truncate(evidence, 1000), p.created_at, at);
    return id;
  });
  if (!learned) return null;
  if (confirmedBy) addRunEvent(app, confirmedBy, "status", { text: `omem 记下了一个例子：${p.program} 输出“${truncate(p.excerpt, 120)}”是${KIND_TEXT[p.kind]}，以后直接认出`,
    learnedTrouble: { id: learned, kind: p.kind, program: p.program } });
  if (p.plugin) offerPluginChange(app, p.plugin).catch(() => { /* Asked again with the next example. */ });
  return learned;
}

// ------------------------------------------------------------------ use

/** Recent uses of a "no permission" example: the same arguments on another login answering the same way counts against it. */
const uses = new Map<string, { holder: string; at: number }>();
const USE_MS = 30 * 60_000;

/**
 * A learned example that recognizes this failure (never an exit code 0), with the apply link of this output
 * where the example learned one. Recorded as a hit and as a run event; two answers the same way on other
 * logins put a "no permission" away.
 */
export function learnedTrouble(app: App, s: Seen & { code: number; output: string }) {
  if (s.code === 0 || !s.output) return null;
  const examples = all<Example>(app.db, "select * from learned_command_troubles where plugin=? and program=? and disabled=0 order by hits desc, confirmed_at desc", s.plugin, s.program);
  if (!examples.length) return null;
  const text = normalizeOutput(s.output.slice(-20_000));
  const hit = examples.find(e => text.includes(e.pattern));
  if (!hit) return null;
  run(app.db, "update learned_command_troubles set hits=hits+1, last_hit_at=? where id=?", now(), hit.id);
  if (hit.kind === "denied") {
    const key = `${hit.id}\n${s.argsHash}`, prev = uses.get(key);
    for (const [k, u] of uses) if (Date.now() - u.at > USE_MS) uses.delete(k);
    if (prev && prev.holder !== s.holder && Date.now() - prev.at < USE_MS) {
      const misses = hit.misses + 1;
      run(app.db, "update learned_command_troubles set misses=? where id=?", misses, hit.id);
      if (misses >= 2) disableExample(app, hit.id, "别的登录跑同一条命令也同样被拒，已经两次：它说的多半不是这份登录没权限");
      uses.delete(key);
    } else uses.set(key, { holder: s.holder, at: Date.now() });
  }
  const applyUrl = hit.kind === "denied" ? linkIn(s.output, hit.apply_prefix) : null;
  const why = `按学到的例子认出：${KIND_TEXT[hit.kind]}`;
  addRunEvent(app, s.runId, "status", { text: `${why}（${s.program}：${truncate(hit.excerpt, 120)}）`, learnedTrouble: { id: hit.id, kind: hit.kind, program: s.program, applyUrl } });
  return { id: hit.id, kind: hit.kind, applyUrl, why, excerpt: hit.excerpt,
    notice: `omem 按之前确认过的例子认出这是${KIND_TEXT[hit.kind]}（输出里的“${truncate(hit.excerpt, 80)}”），不用再报告。` };
}

/** The plugin's own code recognized an output an example also recognizes: the example is no longer needed for its rules. */
export function pluginRecognized(app: App, plugin: string, program: string, output: string) {
  const examples = all<Example>(app.db, "select id, pattern from learned_command_troubles where plugin=? and program=? and covered_at is null", plugin, program);
  if (!examples.length) return;
  const text = normalizeOutput(output.slice(-20_000));
  for (const e of examples) if (text.includes(e.pattern)) run(app.db, "update learned_command_troubles set covered_at=? where id=?", now(), e.id);
}

function disableExample(app: App, id: string, why: string) {
  run(app.db, "update learned_command_troubles set disabled=1, disabled_at=?, disabled_why=? where id=? and disabled=0", now(), why, id);
}

// ------------------------------------------------------------------ the owner's view

export type LearnedView = {
  id: string; plugin: string; program: string; words: string; kind: LearnKind; excerpt: string; applyPrefix: string | null; evidence: string;
  createdAt: string; confirmedAt: string; hits: number; lastHitAt: string | null; covered: boolean; runId: string | null;
};
export type ProposalView = { id: string; state: "asked" | "running" | "declined" | "text"; askId: string | null; runId: string | null; repo: string | null; examples: number; at: string };

/** One plugin's examples (`plugin` its id) or those of commands no credential plugin owns (`plugin` null). */
export function learnedExamples(app: App, plugin: string | null): { examples: LearnedView[]; proposal: ProposalView | null } {
  const rows = plugin === null
    ? all<Example>(app.db, "select * from learned_command_troubles where plugin='' and disabled=0 order by coalesce(last_hit_at, confirmed_at) desc limit 200")
    : all<Example>(app.db, "select * from learned_command_troubles where substr(plugin, 1, length(?) + 1) = ? || ':' and disabled=0 order by coalesce(last_hit_at, confirmed_at) desc limit 200", plugin, plugin);
  const examples = rows.map(e => ({ id: e.id, plugin: e.plugin, program: e.program, words: e.words, kind: e.kind, excerpt: e.excerpt, applyPrefix: e.apply_prefix,
    evidence: e.evidence, createdAt: e.created_at, confirmedAt: e.confirmed_at, hits: e.hits, lastHitAt: e.last_hit_at, covered: !!e.covered_at, runId: e.run_id }));
  const p = plugin === null ? undefined : one<{ id: string; state: ProposalView["state"]; ask_id: string | null; run_id: string | null; repo: string | null; examples: string; updated_at: string }>(app.db,
    "select * from command_trouble_proposals where plugin=? order by created_at desc limit 1", plugin);
  return { examples, proposal: p ? { id: p.id, state: p.state, askId: p.ask_id, runId: p.run_id, repo: p.repo, examples: (JSON.parse(p.examples) as string[]).length, at: p.updated_at } : null };
}

/** The owner deletes one: kept as a tombstone so the same evidence does not teach it again. */
export function deleteExample(app: App, id: string) {
  const e = one<Example>(app.db, "select * from learned_command_troubles where id=?", id);
  if (!e || e.disabled) throw new HttpError(404, "没有这个例子");
  disableExample(app, id, "本人删除");
  run(app.db, "delete from command_trouble_reports where plugin=? and program=? and kind=? and pattern=?", e.plugin, e.program, e.kind, e.pattern);
  return { ok: true };
}

// ------------------------------------------------------------------ changing the plugin's rules

const HANDLER = "command-trouble-learned";
const real = (x: string) => { try { return realpathSync(x); } catch { return resolve(x); } };

/** Where the plugin's code lives as a Git repository omem may start a coding run on, or why there is none. */
export async function pluginRepository(app: App, pluginId: string): Promise<{ repo: string; dir: string; name: string } | { repo: null; why: string; name: string }> {
  const { findPlugin } = await import("../plugins/registry.ts");
  const { installInfo } = await import("../plugins/install.ts");
  const { git, isGitRepo } = await import("../core/git.ts");
  const p = findPlugin(pluginId);
  if (!p) return { repo: null, why: "这个插件现在没有加载", name: pluginId };
  const name = p.manifest.name ?? pluginId;
  if (p.source === "builtin") return { repo: null, why: "它是 omem 自带的插件", name };
  const info = installInfo(p.dir);
  const local = info?.source && !/^(npm:|github:)/.test(info.source) && existsSync(info.source) ? info.source : null;
  if (info && !local) return { repo: null, why: `它是从 ${info.source} 装的，这台机器上没有它的源码仓库`, name };
  const dir = local ?? p.dir;
  if (!isGitRepo(dir)) return { repo: null, why: `它的目录（${dir}）不是 Git 仓库`, name };
  const top = git(dir, ["rev-parse", "--show-toplevel"]).stdout.trim();
  // The data directory's own history (the library) is no place for a coding run.
  if (!top || real(top) === real(app.home)) return { repo: null, why: "它在 omem 数据目录的 Git 记录里，不是单独的仓库", name };
  return { repo: real(top), dir: relative(real(top), real(dir)) || ".", name };
}

function examplesText(examples: Example[]) {
  return examples.map((e, i) => [
    `${i + 1}. 程序 ${e.program}${e.words ? `，命令 ${e.words}` : ""}；原因：${KIND_TEXT[e.kind]}（${e.kind}）`,
    `   关键输出（omem 把数字、id、链接和引号里的值当成可变的）：${e.excerpt}`,
    ...(e.apply_prefix ? [`   申请链接：输出里第一个以 ${e.apply_prefix} 开头的链接`] : []),
  ].join("\n")).join("\n");
}

/** Plugins whose question is being written (the repository lookup is async): one question at a time. */
const offering = new Set<string>();

/**
 * Three or more examples of one plugin its code does not cover and no proposal has included: ask the owner once.
 * Not again while that ask is open, and never again for the same examples. Resolves to the proposal's id, if any.
 */
export async function offerPluginChange(app: App, kind: string) {
  const pluginId = kind.split(":")[0]!;
  const fresh = () => all<Example>(app.db, `select * from learned_command_troubles where substr(plugin, 1, length(?) + 1) = ? || ':' and disabled=0
    and covered_at is null and proposal_id is null order by confirmed_at`, pluginId, pluginId);
  const open = () => !!one(app.db, `select 1 from command_trouble_proposals p join asks a on a.id = p.ask_id
    where p.plugin = ? and p.state = 'asked' and a.status = 'pending' limit 1`, pluginId);
  if (offering.has(pluginId) || open() || fresh().length < PROPOSE_AT) return null;
  offering.add(pluginId);
  try {
    const where = await pluginRepository(app, pluginId);
    return withinTx(app.db, () => {
      const list = fresh();
      if (open() || list.length < PROPOSE_AT) return null;
      const intro = `插件“${where.name}”的命令有 ${list.length} 种失败输出它的代码认不出，omem 已经从助手的报告和之后的结果里确认了原因，现在按学到的例子认：\n\n${examplesText(list)}\n\n`;
      const question = "why" in where ? `${intro}${where.why}，omem 没法替它改代码。要把这些例子的文字给你，交给插件的作者吗？`
        : `${intro}要让 Agent 改插件的规则（outcome 钩子）并加测试吗？会在它的仓库 ${where.repo} 上发起一次编码交办，改完照常交你评审，不会自动合并或重新加载。`;
      const id = newId("ctp");
      const ask = createAsk(app, { runId: null, conversationId: null, userId: OWNER, question,
        options: [{ label: where.repo ? "让 Agent 改插件" : "给我例子的文字" }, { label: "不用" }], allowText: false,
        context: { handler: HANDLER, proposal: id, plugin: pluginId } });
      run(app.db, `insert into command_trouble_proposals(id,plugin,ask_id,run_id,examples,repo,state,created_at,updated_at) values(?,?,?,?,?,?,?,?,?)`,
        id, pluginId, ask.id, null, JSON.stringify(list.map(e => e.id)), where.repo, "asked", now(), now());
      for (const e of list) run(app.db, "update learned_command_troubles set proposal_id=? where id=?", id, e.id);
      return id;
    });
  } finally { offering.delete(pluginId); }
}

/** The brief of the coding run that changes a plugin's rules. */
export function changeBrief(name: string, pluginId: string, dir: string, examples: Example[]) {
  return [`插件“${name}”（${pluginId}）的凭据命令有 ${examples.length} 种失败输出它的代码认不出。omem 从助手的报告和之后的结果里确认过原因，目前按学到的例子认。请改这个插件，让它的代码自己认出这些情况。`,
    "", `插件目录：${dir}`, "", "例子：", examplesText(examples), "",
    "要求：",
    "- 改命令登记里的 outcome(call, ctx) 钩子（没有就加一个；说明在 @omem-ai/plugin-sdk 的 credential.ts 和 README 的“凭据”一节）：认出时返回 { reason, applyUrl? }，applyUrl 取这次输出里的申请链接；认不出返回 null，不要把别的失败认成这几种。",
    "- 关键输出里的数字、id、链接和引号里的值会变，按形状认，不要写死。",
    "- 每个例子加一个测试：照关键输出编一段输出，换几个数字和 id，断言 outcome 的结果；再加一个不相干的失败，断言返回 null。",
    "- 只改这个插件，不动别的；不要合并、发布或重新加载，改完交本人评审。",
  ].join("\n");
}

registerAskHandler(HANDLER, async (app, ask, context) => {
  const id = String(context.proposal ?? "");
  const p = one<{ plugin: string; examples: string }>(app.db, "select plugin, examples from command_trouble_proposals where id=?", id);
  if (!p) return;
  const set = (state: ProposalView["state"], result: string, runId: string | null = null) => {
    run(app.db, "update command_trouble_proposals set state=?, run_id=?, updated_at=? where id=?", state, runId, now(), id);
    run(app.db, "update asks set result = ? where id = ?", truncate(result, 4000), ask.id);
  };
  if (ask.choice !== 0) return set("declined", "不改插件；学到的例子照常用");
  const ids = JSON.parse(p.examples) as string[];
  const examples = all<Example>(app.db, `select * from learned_command_troubles where id in (${ids.map(() => "?").join(",")}) and disabled=0`, ...ids);
  if (!examples.length) return set("declined", "这些例子都已经删了，没有要改的");
  const where = await pluginRepository(app, p.plugin);
  if (!where.repo) return set("text", `例子（交给插件的作者）：\n${examplesText(examples)}`);
  const { createSpace, findSpace, listSpaces } = await import("../core/spaces.ts");
  let space = listSpaces(app).find(s => s.rootPath && real(s.rootPath) === where.repo);
  if (!space) {
    let sid = `plugin-${p.plugin}`;
    for (let i = 2; findSpace(app, sid); i++) sid = `plugin-${p.plugin}-${i}`;
    space = createSpace(app, { id: sid, name: `插件 ${where.name} 的源码`, kind: "repo", rootPath: where.repo, description: `插件 ${where.name}（${p.plugin}）的源码仓库，omem 为改它认失败原因的规则建的空间。` });
  }
  const { queueCodeWork } = await import("./code-delegate.ts");
  const r = queueCodeWork(app, { spaceId: space.id, title: truncate(`改插件 ${where.name} 认失败原因的规则`, 80), userId: OWNER,
    input: { task: changeBrief(where.name, p.plugin, where.dir, examples), repos: [space.id] } });
  set("running", `已在 ${where.repo} 上发起编码交办 ${r.id}，改完交你评审`, r.id);
});
