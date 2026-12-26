import type { App } from "../../core/app.ts";
import { all, one, run, withinTx } from "../../core/db.ts";
import { nameForOthers } from "../../core/users.ts";
import { HttpError, newId, now, truncate } from "../../core/util.ts";
import { cancelAsk } from "../../kernel/asks/asks.ts";
import { applicationUrl } from "../../kernel/agent/credentials/credential-access.ts";
import { addRunEvent } from "../../kernel/agent/run/runs.ts";
import { sandboxFailure } from "../../kernel/agent/run/run-trouble.ts";
import { visibleRuns, type RunAudience } from "../../kernel/identity/run-scope.ts";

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
 *   kept as a tombstone, so new evidence never restores an example the owner deleted.
 * - **Immediate proof**: an unrecognized read fails on the member's login and succeeds unchanged on the
 *   owner's. A login check distinguishes access denial from an expired or missing login. No plugin changes.
 */

export type LearnKind = "denied" | "expired" | "unauthenticated";
const KIND_TEXT: Record<LearnKind, string> = { denied: "没有权限", expired: "登录过期", unauthenticated: "没登录" };
const DAY = 86_400_000;
/** A login the person may renew in a minute or two; an application takes longer than a quick retry. */
const RENEW_MS = 60_000, APPLY_MS = 10 * 60_000;
/** Characters of meaning the excerpt needs once ids and generic words are taken out (a CJK character counts double). */
const MIN_MEANING = 12;

type Example = {
  id: string; plugin: string; program: string; words: string; kind: LearnKind; pattern: string; excerpt: string; apply_prefix: string | null;
  run_id: string | null; evidence: string; created_at: string; confirmed_at: string; hits: number; last_hit_at: string | null;
  misses: number; disabled: number; disabled_at: string | null; disabled_why: string | null; covered_at: string | null; proposal_id: string | null;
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
  return outputApplyUrl(output, prefix);
}
/** Application links from command output use the same extraction for new and learned evidence. */
export function outputApplyUrl(output: string, prefix?: string) {
  for (const m of output.matchAll(/https?:\/\/[^\s"'`<>()（）[\]【】「」“”]+/gi)) {
    const url = m[0].replace(/[.,;，。；]+$/, "");
    if (!prefix || url.startsWith(prefix)) return applicationUrl(url);
  }
  return null;
}

// ------------------------------------------------------------------ reports and proof

const guestRun = async (app: App, runId: string | null | undefined) =>
  !!runId && !!await one(app.db, "select 1 from runs where id = ? and (kind = 'guest' or json_extract(input, '$.role') = 'guest')", runId);
const ago = (iso: string) => Date.now() - Date.parse(iso);
async function purge(app: App) {
  await run(app.db, "delete from command_trouble_reports where created_at < ?", new Date(Date.now() - DAY).toISOString());
}

/** An overloaded service can answer a moment later, even on the very same login. */
export function commandRateLimited(output: string) {
  return /\bHTTP(?:\/\d+(?:\.\d+)?)?\s+429\b|\b429\s+too many requests\b|\bRATE_LIMITED\b|"(?:status(?:_?code)?|code)"\s*:\s*"?429\b/i.test(output);
}

export type Report = {
  /** The credential kind (`<plugin>:<id>`), or "" for a command no credential plugin owns. */
  plugin: string; program: string; words: string; kind: LearnKind; argsHash: string; holder: string;
  runId: string; output: string; why: string; applyUrl?: string | null;
};

/** An agent's report the plugin had no opinion on: kept for a day, until what happens next proves or refutes it. */
export async function rememberReport(app: App, r: Report) {
  if (await guestRun(app, r.runId) || sandboxFailure(r.output) || commandRateLimited(r.output)) return;
  const found = decisiveExcerpt(r.output, r.why, r.kind);
  if (!found) return;
  await purge(app);
  await withinTx(app.db, async () => {
    await run(app.db, "delete from command_trouble_reports where plugin=? and program=? and args_hash=? and holder=? and kind=?", r.plugin, r.program, r.argsHash, r.holder, r.kind);
    await run(app.db, `insert into command_trouble_reports(id,plugin,program,words,kind,pattern,excerpt,apply_prefix,args_hash,holder,run_id,why,created_at)
      values(?,?,?,?,?,?,?,?,?,?,?,?,?)`, newId("ctr"), r.plugin, r.program, truncate(r.words, 200), r.kind, found.pattern, found.excerpt,
      r.kind === "denied" ? linkPrefix(r.applyUrl) : null, r.argsHash, r.holder, r.runId, truncate(r.why, 600), now());
  });
}

/** The owner reran the exact read successfully; the caller has checked which kind of trouble it proves. */
export async function learnOwnerFallback(app: App, r: Report & { stderr: string }) {
  if (await guestRun(app, r.runId) || sandboxFailure(r.stderr + "\n" + r.output) || commandRateLimited(r.stderr + "\n" + r.output)) return null;
  const line = r.stderr.split("\n").map(l => l.trim()).filter(Boolean).at(-1) ?? "";
  const relevant = r.output.slice(-8000).split("\n").map(l => l.trim()).filter(Boolean).reverse()
    .find(l => Object.values(KEYWORDS).some(re => re.test(l))) ?? "";
  const found = decisiveExcerpt(r.output, relevant, r.kind) ?? decisiveExcerpt(r.stderr, line, r.kind);
  if (!found) return null;
  return learn(app, { plugin: r.plugin, program: r.program, words: truncate(r.words, 200), kind: r.kind,
    ...found, apply_prefix: r.kind === "denied" ? linkPrefix(r.applyUrl) : null, run_id: r.runId, created_at: now() },
    "本人的登录原样重跑成功", r.runId);
}

type Seen = { plugin: string; program: string; argsHash: string; holder: string; runId: string };

/**
 * The same command succeeded: a pending "no permission" is proved by another login (or the same one after time
 * to apply); a pending "no login" or "expired" by the same login once it is usable again (`renewed`).
 */
export async function commandSucceeded(app: App, s: Seen, renewed: (holder: string) => boolean | Promise<boolean>) {
  if (await guestRun(app, s.runId)) return;
  const pending = await all<Pending>(app.db, "select * from command_trouble_reports where plugin=? and program=? and args_hash=? and created_at >= ?",
    s.plugin, s.program, s.argsHash, new Date(Date.now() - DAY).toISOString());
  for (const p of pending) {
    let evidence: string | null = null;
    if (p.kind === "denied") {
      if (p.holder !== s.holder) evidence = `${await nameForOthers(app, p.holder)}的登录被拒后，同一条命令用${await nameForOthers(app, s.holder)}的登录成功了`;
      else if (ago(p.created_at) >= APPLY_MS) evidence = `${await nameForOthers(app, p.holder)}的登录被拒，过了一段时间（多半申请了权限）同一条命令成功了`;
    } else if (p.holder === s.holder && await renewed(s.holder) && ago(p.created_at) >= RENEW_MS) {
      // A retry a moment later that works says the failure passed, not that a login was renewed.
      evidence = `${await nameForOthers(app, p.holder)}重新登录后，同一条命令成功了`;
    }
    if (evidence) await learn(app, p, `${p.why ? `助手：${p.why}；` : ""}${evidence}`, s.runId);
  }
}

/** The same command failed the same way on another login: a pending "no permission" was not about the login. */
export async function commandFailedElsewhere(app: App, s: Seen, output: string) {
  const pending = await all<Pending>(app.db, "select * from command_trouble_reports where plugin=? and program=? and args_hash=? and kind='denied' and holder != ?",
    s.plugin, s.program, s.argsHash, s.holder);
  if (!pending.length) return;
  const text = normalizeOutput(output);
  for (const p of pending) if (text.includes(p.pattern)) await run(app.db, "delete from command_trouble_reports where id=?", p.id);
}

/** Keep proved evidence as an example; owner deletions remain tombstones. */
export async function learn(app: App, p: Omit<Pending, "id" | "args_hash" | "holder" | "why"> & { id?: string }, evidence: string, confirmedBy?: string) {
  const at = now();
  const learned = await withinTx(app.db, async () => {
    if (p.id) await run(app.db, "delete from command_trouble_reports where id=?", p.id);
    const old = await one<Example>(app.db, "select * from learned_command_troubles where plugin=? and program=? and kind=? and pattern=?", p.plugin, p.program, p.kind, p.pattern);
    if (old && !old.disabled) {
      await run(app.db, "update learned_command_troubles set confirmed_at=?, evidence=? where id=?", at, truncate([old.evidence, evidence].filter(Boolean).join("\n"), 1000), old.id);
      return null;
    }
    if (old) {
      if (old.disabled_why === "本人删除") return null;
      const fresh = Date.parse(p.created_at) > Date.parse(old.disabled_at ?? at) && ago(old.disabled_at ?? at) >= DAY;
      if (!fresh) return null;
      await run(app.db, `update learned_command_troubles set disabled=0, disabled_at=null, disabled_why=null, misses=0, confirmed_at=?, evidence=?, excerpt=?, apply_prefix=?,
        run_id=?, words=? where id=?`, at, truncate(evidence, 1000), p.excerpt, p.apply_prefix, p.run_id, p.words, old.id);
      return old.id;
    }
    const id = newId("lct");
    await run(app.db, `insert into learned_command_troubles(id,plugin,program,words,kind,pattern,excerpt,apply_prefix,run_id,evidence,created_at,confirmed_at)
      values(?,?,?,?,?,?,?,?,?,?,?,?)`, id, p.plugin, p.program, p.words, p.kind, p.pattern, p.excerpt, p.apply_prefix, p.run_id, truncate(evidence, 1000), p.created_at, at);
    return id;
  });
  if (!learned) return null;
  if (confirmedBy) await addRunEvent(app, confirmedBy, "status", { text: `omem 记下了一个例子：${p.program} 输出“${truncate(p.excerpt, 120)}”是${KIND_TEXT[p.kind]}，以后直接认出`,
    learnedTrouble: { id: learned, kind: p.kind, program: p.program } });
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
export async function learnedTrouble(app: App, s: Seen & { code: number; output: string }, allowedKinds?: readonly LearnKind[]) {
  if (s.code === 0 || !s.output || sandboxFailure(s.output) || commandRateLimited(s.output)) return null;
  const examples = await all<Example>(app.db, "select * from learned_command_troubles where plugin=? and program=? and disabled=0 order by hits desc, confirmed_at desc", s.plugin, s.program);
  if (!examples.length) return null;
  const text = normalizeOutput(s.output.slice(-20_000));
  const hit = examples.find(e => (!allowedKinds || allowedKinds.includes(e.kind)) && text.includes(e.pattern));
  if (!hit) return null;
  await run(app.db, "update learned_command_troubles set hits=hits+1, last_hit_at=? where id=?", now(), hit.id);
  if (hit.kind === "denied") {
    const key = `${hit.id}\n${s.argsHash}`, prev = uses.get(key);
    for (const [k, u] of uses) if (Date.now() - u.at > USE_MS) uses.delete(k);
    if (prev && prev.holder !== s.holder && Date.now() - prev.at < USE_MS) {
      const misses = hit.misses + 1;
      await run(app.db, "update learned_command_troubles set misses=? where id=?", misses, hit.id);
      if (misses >= 2) await disableExample(app, hit.id, "别的登录跑同一条命令也同样被拒，已经两次：它说的多半不是这份登录没权限");
      uses.delete(key);
    } else uses.set(key, { holder: s.holder, at: Date.now() });
  }
  const applyUrl = hit.kind === "denied" ? linkIn(s.output, hit.apply_prefix) : null;
  const why = `按学到的例子认出：${KIND_TEXT[hit.kind]}`;
  await addRunEvent(app, s.runId, "status", { text: `${why}（${s.program}：${truncate(hit.excerpt, 120)}）`, learnedTrouble: { id: hit.id, kind: hit.kind, program: s.program, applyUrl } });
  return { id: hit.id, kind: hit.kind, applyUrl, why, excerpt: hit.excerpt,
    notice: `omem 按之前确认过的例子认出这是${KIND_TEXT[hit.kind]}（输出里的“${truncate(hit.excerpt, 80)}”），不用再报告。` };
}

/** The plugin's own code recognized an output an example also recognizes: the example is no longer needed for its rules. */
export async function pluginRecognized(app: App, plugin: string, program: string, output: string) {
  const examples = await all<Example>(app.db, "select id, pattern from learned_command_troubles where plugin=? and program=? and covered_at is null", plugin, program);
  if (!examples.length) return;
  const text = normalizeOutput(output.slice(-20_000));
  for (const e of examples) if (text.includes(e.pattern)) await run(app.db, "update learned_command_troubles set covered_at=? where id=?", now(), e.id);
}

async function disableExample(app: App, id: string, why: string) {
  await run(app.db, "update learned_command_troubles set disabled=1, disabled_at=?, disabled_why=? where id=? and disabled=0", now(), why, id);
}

// ------------------------------------------------------------------ the owner's view

export type LearnedView = {
  id: string; plugin: string; program: string; words: string; kind: LearnKind; excerpt: string; applyPrefix: string | null; evidence: string;
  createdAt: string; confirmedAt: string; hits: number; lastHitAt: string | null; covered: boolean; runId: string | null;
};
export type ProposalView = { id: string; state: "asked" | "running" | "declined" | "text"; askId: string | null; runId: string | null; repo: string | null; examples: number; at: string };

export type CommandProposalHistory = { id: string; plugin: string; state: ProposalView["state"]; ask_id: string | null;
  run_id: string | null; repo: string | null; examples: string; created_at: string; updated_at: string };

/** Retired proposals are read-only, with the same run visibility as other history. */
export async function commandProposalHistory(app: App, viewer: RunAudience | undefined, query: {
  id?: string; before?: { at: string; id: string }; state?: ProposalView["state"]; excludeDeclined?: boolean; limit: number;
}): Promise<CommandProposalHistory[]> {
  const visible = visibleRuns(viewer, "r");
  return all<CommandProposalHistory>(app.db, `select p.* from command_trouble_proposals p left join runs r on r.id=p.run_id
    where (? is null or p.id=?) and (? is null or p.state=?) and (?=0 or p.state<>'declined')
      and (? is null or p.created_at<? or (p.created_at=? and p.id>?))
      and (p.run_id is null or (r.id is not null and ${visible.sql}))
    order by p.created_at desc,p.id limit ?`, query.id ?? null, query.id ?? null, query.state ?? null, query.state ?? null, query.excludeDeclined ? 1 : 0,
    query.before?.at ?? null, query.before?.at ?? null, query.before?.at ?? null, query.before?.id ?? "",
    ...visible.params, query.limit);
}

/** One plugin's examples (`plugin` its id) or those of commands no credential plugin owns (`plugin` null). */
export async function learnedExamples(app: App, plugin: string | null): Promise<{ examples: LearnedView[]; proposal: ProposalView | null }> {
  const rows = plugin === null
    ? await all<Example>(app.db, "select * from learned_command_troubles where plugin='' and disabled=0 order by coalesce(last_hit_at, confirmed_at) desc limit 200")
    : await all<Example>(app.db, "select * from learned_command_troubles where substr(plugin, 1, length(?) + 1) = ? || ':' and disabled=0 order by coalesce(last_hit_at, confirmed_at) desc limit 200", plugin, plugin);
  const examples = rows.map(e => ({ id: e.id, plugin: e.plugin, program: e.program, words: e.words, kind: e.kind, excerpt: e.excerpt, applyPrefix: e.apply_prefix,
    evidence: e.evidence, createdAt: e.created_at, confirmedAt: e.confirmed_at, hits: e.hits, lastHitAt: e.last_hit_at, covered: !!e.covered_at, runId: e.run_id }));
  const p = plugin === null ? undefined : await one<{ id: string; state: ProposalView["state"]; ask_id: string | null; run_id: string | null; repo: string | null; examples: string; updated_at: string }>(app.db,
    "select * from command_trouble_proposals where plugin=? order by created_at desc limit 1", plugin);
  return { examples, proposal: p ? { id: p.id, state: p.state, askId: p.ask_id, runId: p.run_id, repo: p.repo, examples: (JSON.parse(p.examples) as string[]).length, at: p.updated_at } : null };
}

/** The owner deletes one: kept as a tombstone so the same evidence does not teach it again. */
export async function deleteExample(app: App, id: string) {
  return withinTx(app.db, async () => {
    const e = await one<Example>(app.db, "select * from learned_command_troubles where id=?", id);
    if (!e || e.disabled) throw new HttpError(404, "没有这个例子");
    await disableExample(app, id, "本人删除");
    await run(app.db, "delete from command_trouble_reports where plugin=? and program=? and kind=? and pattern=?", e.plugin, e.program, e.kind, e.pattern);
    return { ok: true };
  });
}

/** Retire old plugin-change questions on startup, keeping proposals and examples for history. */
export async function cancelPluginChangeAsks(app: App) {
  for (const a of await all<{ id: string; context: string }>(app.db, "select id, context from asks where status='pending'"))
    if (JSON.parse(a.context ?? "{}").handler === "command-trouble-learned")
      await cancelAsk(app, a.id, "学到的例子直接用于识别命令结果，不再提议修改插件代码");
}
