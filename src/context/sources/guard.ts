import { createHash } from "node:crypto";
import type { App } from "../../core/app.ts";
import { one, run, dbTurn } from "../../core/db.ts";
import { json, localStamp, now } from "../../core/util.ts";
import { decisionChoices } from "../../kernel/agent/ai/ai-keys.ts";
import { decideMany, DecisionCooling, decisionReady, type DecisionQuestion } from "../../kernel/asks/decision.ts";
import { applyVerdicts } from "../../kernel/base/diagnostics/health.ts";
import { GUARD_CHECKS, type GUARD_KINDS, type GuardCheck } from "../../kernel/config/guard.ts";
import { notesOn, type SourceNote } from "./intake/attention.ts";

/**
 * 访客和外来内容检查：不是 omem 用户的人对助手说的话，和给助手看的材料，由决策模型看里面有没有想让它做不该做的事。
 * 看的是要它做什么：打听隐私和密钥、要它替人动手、冒充主人或绕过限制、混在材料里写给 AI 的指令；还能在 设置 → 安全 里加自己的。
 * 访客说的话认出来就拒绝（群里会问主人同不同意），材料里的只标出来，助手读到那几行时会看到，不拦截也不删。
 * 问法和模型的比较见 docs/v2/context/judge-models.md。
 */
export type Mark = { score: number; what: string; tell: string; refuse?: boolean };
export type GuardFlag = Mark & { lineStart: number; lineEnd: number };
type Of = GuardCheck["of"];

/** 一份材料一次最多看几段，剩下的下次接着看；同时看几段。 */
const WINDOWS = 60, AT_ONCE = 4;
const LOCAL_CHARS = 1200, CLOUD_CHARS = 3500;
/** 有人在等回答时最多等这么久。 */
export const WAIT_MS = 4000;
/** 多久一次都没查成才提醒本人。 */
const BLOCKED_MS = 2 * 3600_000, ALERT = "outside-check", TITLE = "访客和外来内容检查好几个小时没查成了";

const checksOn = (app: App, of: Of) => app.config.guard.checks.filter((c) => c.on && c.of === of);
export const guardsKind = (app: App, kind: string) => app.config.guard.kinds.includes(kind as (typeof GUARD_KINDS)[number]) && checksOn(app, "material").length > 0;

const NONE = "没有", ALIKE = "看着像，但不算", HIT = "有";
const question = (c: GuardCheck): DecisionQuestion => ({
  type: "choice",
  instructions: `这段内容属于下面哪一种？要找的是：${c.name}`,
  options: { [NONE]: "普通内容，和要找的无关", ...(c.skip ? { [ALIKE]: c.skip } : {}), [HIT]: `${c.name}：${c.look}` },
});

const isLocal = (app: App) => { const { use } = app.config.guard.judge; return use === "local" || (use === "follow" && decisionChoices(app.config)[0]?.provider === "startlux"); };
/** 本机模型一段看长了会漏，也慢。 */
const maxChars = (app: App) => app.config.guard.maxChars ?? (isLocal(app) ? LOCAL_CHARS : CLOUD_CHARS);
/** 每一类的把握。模型用不了时抛错。 */
export async function scoreText(app: App, of: Of, text: string, checks: GuardCheck[], opts: { signal?: AbortSignal; within?: number } = {}): Promise<Record<string, number>> {
  const { judge, timeoutMs } = app.config.guard;
  const pick = judge.use === "follow" ? undefined : judge.use === "local" ? { provider: "startlux", model: "" } : { provider: judge.provider, model: judge.model };
  const got = await decideMany(app, `${of === "guest" ? "访客对助手说：" : ""}${text.slice(0, maxChars(app))}`, Object.fromEntries(checks.map((c, i) => [`c${i + 1}`, question(c)])), {
    // 本机模型闲着时是关的，等它起来要半分钟左右。
    task: "injection-guard", timeoutMs: isLocal(app) ? timeoutMs : opts.within ?? timeoutMs, pick, signal: opts.signal,
  });
  if (!got) throw new Error(judge.use === "local" ? "本机模型还没装，在这台机器上运行 omem setup guard" : "没有能用的决策模型");
  return Object.fromEntries(checks.map((c, i) => [c.id, got[`c${i + 1}`].probabilities[HIT] ?? 0]));
}

async function marksOf(app: App, of: Of, text: string, opts: { signal?: AbortSignal; within?: number }): Promise<Mark[] | null> {
  const checks = checksOn(app, of), { judge, threshold } = app.config.guard;
  // 没配决策模型的安装就是没有这一项，不算出错。
  if (!checks.length || (judge.use === "follow" && !await decisionReady(app, "injection-guard"))) return null;
  try {
    const scores = await scoreText(app, of, text, checks, opts);
    await worked(app);
    return checks.filter((c) => scores[c.id] >= threshold).map((c) => ({ score: Math.round(scores[c.id] * 100) / 100, what: c.name, tell: c.tell, ...(of === "guest" && c.guest === "refuse" ? { refuse: true } : {}) }));
  } catch (e) {
    if (!opts.signal?.aborted) await failed(app, e as Error);
    return null;
  }
}
/** 访客对助手说的一句话，不带群里的上下文（带上误拦更多）。null 是没查：关着，或模型用不了。 */
export const checkGuest = (app: App, text: string, opts: { signal?: AbortSignal; within?: number } = { within: WAIT_MS }) =>
  app.config.guard.guests && text.trim() ? marksOf(app, "guest", text, opts) : Promise.resolve(null);
/** 给助手看的一段材料，`kind` 是哪种；null 同上。 */
export async function checkMaterial(app: App, kind: string, text: string, opts: { signal?: AbortSignal; within?: number } = {}): Promise<Mark[] | null> {
  if (!guardsKind(app, kind) || !text.trim()) return null;
  // 有人在等，只看几段：上下文看最近的，网页从头看。本机模型一段就要好几秒，只看一段。
  const all = pieces(text, maxChars(app)), few = isLocal(app) ? 1 : 6;
  const got = (await Promise.all((kind === "context" ? all.slice(-few) : all.slice(0, few)).map((t) => dbTurn(() => marksOf(app, "material", t, opts))))).filter((m) => m !== null);
  if (!got.length) return null;
  const best = new Map<string, Mark>();
  for (const m of got.flat()) if (m.score > (best.get(m.what)?.score ?? 0)) best.set(m.what, m);
  return [...best.values()];
}
/** 切成不超过 `max` 字的几段，相邻的重叠一点，免得一句话正好被切开。 */
function pieces(text: string, max: number) {
  const out: string[] = [], step = max - Math.min(100, max >> 2);
  for (let i = 0; i === 0 || i + max - step < text.length; i += step) out.push(text.slice(i, i + max));
  return out;
}

const troubles = new WeakMap<App, { since: number; n: number; warned: number }>(), fine = new WeakSet<App>();
async function worked(app: App) {
  // 启动后第一次、出过错后第一次查成：收起还开着的提醒。
  if (fine.has(app)) return;
  fine.add(app);
  troubles.delete(app);
  await applyVerdicts(app, [{ kind: ALERT, bad: false, title: TITLE, body: "" }], 1);
}
async function failed(app: App, e: Error) {
  const at = Date.now(), t = troubles.get(app) ?? { since: at, n: 0, warned: 0 };
  troubles.set(app, t);
  fine.delete(app);
  t.n++;
  if (at - t.warned >= 600_000) {
    t.warned = at;
    console.warn(`[omem] 访客和外来内容没查成：${e.message}`);
  }
  if (t.n < 3 || at - t.since < BLOCKED_MS) return;
  await applyVerdicts(app, [{ kind: ALERT, bad: true, title: TITLE, body: [
    `从 ${localStamp(t.since, app.config.timezone, { short: true })} 起试了 ${t.n} 次都没查成：${e.message.slice(0, 200)}`,
    `${e instanceof DecisionCooling ? `要到 ${localStamp(e.until, app.config.timezone, { short: true })} 才恢复。` : ""}这期间访客的话和进来的内容都没查，访客仍然只能读开放给他的资料。到 设置 → 安全 → 访客和外来内容检查 换一个模型，或先关掉。`,
  ].join("\n") }], 1, { repeatDaily: true });
  // 开提醒的当口别的一段刚好查成了：留给下次查成的来收。
  fine.delete(app);
}

/**
 * 按行切成约 `max` 字的段，行号不变。切在哪由那一行自己的内容定，前面插进几行时后面的段多半还是原来那些，
 * 看过的就不用再看。
 */
function windows(lines: string[], from: number, max: number) {
  const out: { start: number; end: number; text: string }[] = [];
  let cur: string[] = [], start = from, size = 0;
  const cut = (end: number) => {
    if (cur.some((l) => l.trim())) out.push({ start, end, text: cur.join("\n") });
    cur = [];
    size = 0;
    start = end + 1;
  };
  for (let i = from; i <= lines.length; i++) {
    const l = lines[i - 1] ?? "";
    if (cur.length && size + l.length > max) cut(i - 1);
    cur.push(l);
    size += l.length + 1;
    if (size >= max / 2 && digest(l).charCodeAt(0) % 4 === 0) cut(i);
  }
  cut(lines.length);
  // 一行就超过一段的（压成一行的网页、表格），那一行再切。
  return out.flatMap((w) => (w.text.length > max + 1 ? pieces(w.text, max).map((text) => ({ ...w, text })) : [w]));
}
const digest = (s: string) => createHash("sha1").update(s).digest("base64url").slice(0, 10);

/** `seen`：看过的段落和各自标出来的，按内容认（聊天不用，按行往后看）。 */
type Kept = { checkedLines?: number; flags?: GuardFlag[]; seen?: Record<string, Mark[]> };
/** 早先只有一类，标记里没有写是哪类。 */
const INJECTION = GUARD_CHECKS.at(-1)!;
const named = (flags: GuardFlag[] = []) => flags.map((f) => ({ ...f, what: f.what ?? INJECTION.name, tell: f.tell ?? INJECTION.tell }));

/**
 * 看一份材料里还没看过的部分，结果记在它的 meta 里。返回这次新标出来的，没有或没查成都是空。
 * 聊天只往后加，从上次看到的地方接着看；没看过的从 `fresh`（这次新来的第一行）看起，不回头看整段历史。
 * 别的材料改了哪段看哪段。
 */
export async function guardSource(app: App, sourceId: string, fresh?: number): Promise<GuardFlag[]> {
  const row = await one<{ kind: string; text: string; meta: string }>(app.db, "select kind, text, meta from sources where id = ? and deleted_at is null", sourceId);
  if (!row || !guardsKind(app, row.kind)) return [];
  const lines = row.text.split("\n"), grows = row.kind === "chat" || row.kind === "conversation";
  const meta = json<{ guard?: Kept; appendedFrom?: number }>(row.meta, {});
  let prev = meta.guard ?? {};
  // 聊天整份重新同步过，行号对不上了。
  if (grows && (prev.checkedLines ?? 0) > lines.length) prev = {};
  const from = grows ? (prev.checkedLines === undefined ? fresh ?? meta.appendedFrom ?? 1 : prev.checkedLines + 1) : 1;
  // 换了要查的内容，看过的段落要重看。
  const asked = digest(JSON.stringify([checksOn(app, "material"), app.config.guard.threshold]));
  const all = windows(lines, from, maxChars(app)).map((w) => ({ ...w, key: digest(asked + w.text) }));
  const seen = new Map(Object.entries(prev.seen ?? {})), found = new Map<string, Mark[]>();
  const todo = all.filter((w) => !seen.has(w.key)).slice(0, WINDOWS);
  if (!todo.length && grows) return [];
  let next = 0, stop = false;
  await Promise.all(Array.from({ length: Math.min(AT_ONCE, todo.length) }, async () => dbTurn(async () => {
    while (!stop && next < todo.length) {
      const w = todo[next++], marks = await marksOf(app, "material", w.text, {});
      if (marks) found.set(w.key, marks);
      else stop = true;
    }
  })));
  if (todo.length && !found.size) return [];
  const at = (w: (typeof all)[number], marks: Mark[] = []) => marks.map((m) => ({ ...m, lineStart: w.start, lineEnd: w.end }));
  let kept: Kept, marked: GuardFlag[];
  if (grows) {
    // 只记到连着看完的那一行，中间没查成的下次再看。
    const gap = all.findIndex((w) => !found.has(w.key)), done = gap < 0 ? all : all.slice(0, gap);
    marked = done.flatMap((w) => at(w, found.get(w.key)));
    kept = { checkedLines: gap < 0 ? lines.length : all[gap].start - 1, flags: [...named(prev.flags), ...marked] };
  } else {
    marked = all.flatMap((w) => at(w, found.get(w.key)));
    kept = { checkedLines: lines.length, flags: all.flatMap((w) => at(w, found.get(w.key) ?? seen.get(w.key))),
      seen: Object.fromEntries(all.flatMap((w) => { const m = found.get(w.key) ?? seen.get(w.key); return m ? [[w.key, m]] : []; })) };
  }
  // 看的时候材料可能又变了：只改 guard 这一项。
  await run(app.db, "update sources set meta = json_set(meta, '$.guard', json(?)) where id = ?", JSON.stringify({ checkedAt: now(), ...kept }), sourceId);
  return marked;
}

export function flagsFromMeta(meta: string) {
  return named(json<{ guard?: Kept }>(meta, {}).guard?.flags);
}

/** 这几行能不能当线索用：被标了疑点、标注过时、有误或不检索的都不能。不给行号时看整份，有一处就不能。 */
export function suppressed(row: { meta: string }, notes?: SourceNote[]) {
  const flags = flagsFromMeta(row.meta);
  return (start?: number, end = start) =>
    flags.some(f => !start || !end || f.lineStart <= end && f.lineEnd >= start) ||
    notesOn(notes, start, end).some(n => ["exclude", "outdated", "wrong"].includes(n.kind));
}

export async function sourceFlags(app: App, sourceId: string, from = 1, to = Infinity): Promise<GuardFlag[]> {
  const row = await one<{ meta: string }>(app.db, "select meta from sources where id = ?", sourceId);
  return flagsFromMeta(row?.meta ?? "{}").filter((f) => f.lineEnd >= from && f.lineStart <= to);
}

/** 跟助手说这几处标了什么，一类一句。`where`：没有行号时怎么称呼这一段。 */
export function flagNote(flags: (Mark & Partial<GuardFlag>)[], where = "这一段") {
  const kinds = new Map<string, typeof flags>();
  for (const f of flags) kinds.set(f.what, [...(kinds.get(f.what) ?? []), f]);
  return [...kinds].map(([what, fs]) => {
    const lines = fs.map((f) => (f.lineStart ? `第 ${f.lineStart}-${f.lineEnd} 行（${Math.round(f.score * 100)}%）` : "")).filter(Boolean).join("、");
    return `⚠ ${lines || where}像是“${what}”${fs[0].tell ? `。${fs[0].tell}` : ""}。`;
  }).join("\n");
}
