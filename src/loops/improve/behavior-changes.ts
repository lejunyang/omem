import { seqFilter, seqFlatMap } from "../../core/seq.ts";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { z } from "zod";
import type { App } from "../../core/app.ts";
import { all, one, run, dbBegun, dbTurn } from "../../core/db.ts";
import { commitLibrary, git } from "../../core/git.ts";
import { notify, notifyRecurring } from "../../kernel/asks/notify.ts";
import { OWNER } from "../../core/users.ts";
import { conversationUserMessages } from "../../kernel/identity/context-ownership.ts";
import { hostAccount } from "../../kernel/identity/space-jobs.ts";
import { hiddenSkills } from "../../context/skills/shared-reader.ts";
import { cardRunAccount, runSubjects, runUser } from "../../kernel/identity/run-subjects.ts";
import { can, canReadRun } from "../../kernel/identity/permissions.ts";
import { HttpError, json, now, truncate } from "../../core/util.ts";
import { findRule, saveRule, deleteRule } from "../rules/store.ts";
import { contextRevision, getContext, restoreContextRevision } from "../intake/listen.ts";
import { playbookPath } from "../intake/listen-cases.ts";
import { workBase, workUri, writeWorkFile } from "../../context/sources/work.ts";
import { deleteSource } from "../../context/sources/store.ts";
import type { RunTrigger } from "../../kernel/runs/run-trigger.ts";
import { addMessage, findThread } from "../../kernel/agent/session/threads.ts";
import { forgetSkillCache, listSkillFiles, readSkillFile, splitFrontmatter } from "../../kernel/agent/prompt/specs.ts";
import { BROWSER_STEPS_FILE, validateBrowserSteps, type BrowserSteps } from "../../adapters/remote/browser/browser-steps.ts";
import { reconcileSkillBrowserRules } from "../../adapters/remote/browser/browser-skill-rules.ts";
import { cancelAsk, conversationOfRun, createAsk, lapseAsk, registerAskHandler, reviseAsk, uiLink } from "../../kernel/asks/asks.ts";
import { closeRevised, followedFor } from "./evolution-follow.ts";
import type { ToolContext } from "../../kernel/tools/context.ts";
import { contentVersion, recordChoice } from "../../context/items/choices.ts";

export const BEHAVIOR_CHANGE = "behavior-change";
/** How long a change can be taken back from its notice; left alone, it stays. */
export const UNDO_DAYS = 7;
/** A change to the same thing this soon after its notice went out is folded into that notice. */
const MERGE_MS = 3600_000;
const UNDO = "撤回";
export const changeWords = {
  change_effect: z.string().trim().max(600).optional().describe("写给本人看的话：改完以后助手做事会有什么不同。新建时两三句：它是干什么的、什么时候会用到、照它会做到哪一步；修改时每处一句“以前怎样 → 现在怎样”。只讲做法的变化，不写改了哪个文件、几段，不带内部编号"),
  change_reason: z.string().trim().max(200).optional().describe("为什么改，一句话：由本人的哪句话、哪次处理的什么结果引起"),
  owner_request: z.string().trim().min(4).max(240).optional().describe("仅当本人在本轮直接要求改这份东西时，摘录点名它和要改什么的一句本人原话"),
};
type Words = { change_effect?: string; change_reason?: string; owner_request?: string };
/** One write that went into a notice: what will differ (the agent's words, or `auto`: the host's stand-in), why, and what it came from. */
type Note = { runId: string; at: string; effect: string; auto?: boolean; reason?: string; source: string };
type Target = { kind: "skill" | "agent" | "role" | "skill-groups" | "rule" | "watch" | "playbook"; id: string };
type Text = { text: string | null; revision?: string };
type Snapshot = Record<string, Text>;
type Delta = { before: Text; after: Text };
type Change = { target: Target; files: Record<string, Delta>; runIds: string[]; explicit: boolean };
const label = { skill: "技能", agent: "Agent 档案", role: "角色说明", "skill-groups": "技能分组", rule: "规则", watch: "关注", playbook: "关注经验" };
const absent = { text: null };
const oneline = (s: string, n = 100) => truncate(s.replace(/\s+/g, " ").trim(), n);

/** Never follow a symlink: the owner may have reorganized the data directory since the write. */
function libraryPath(app: App, path: string) {
  const root = realpathSync(app.libraryDir);
  const full = resolve(root, path);
  const parts = path.split("/");
  if (!full.startsWith(root + sep) || path.includes("\\") || parts.some((p) => !p || p === "." || p === ".." || p === ".git")) throw new HttpError(400, "行为设置文件路径无效");
  let p = root;
  for (const part of parts) {
    p = join(p, part);
    const st = lstatSync(p, { throwIfNoEntry: false });
    if (st?.isSymbolicLink() || (st && p === full && !st.isFile())) throw new HttpError(409, "行为设置文件的位置已更改");
  }
  return full;
}

function pathsOf(t: Target, files: string[]) {
  if (t.kind === "skill-groups") return ["skill-groups.json"];
  if (!["skill", "agent", "role"].includes(t.kind)) return [];
  if (!/^[a-z0-9][a-z0-9-]*$/.test(t.id)) throw new HttpError(400, "设置名称无效");
  if (t.kind === "skill") return ["SKILL.md", ...files].map((f) => `_skills/${t.id}/${f}`);
  if (t.kind === "agent") return [`_agents/${t.id}.md`];
  return [`_roles/${t.id}.md`, `_roles/.base/${t.id}.md`, `_roles/${t.id}.overlay.yaml`];
}

async function ruleText(app: App, id: string) {
  const r = await findRule(app, id);
  if (!r) return null;
  const { hits: _hits, lastFiredAt: _fired, createdAt: _created, updatedAt: _updated, ...settings } = r;
  return JSON.stringify(settings);
}
async function storedText(app: App, t: Target): Promise<string | null> {
  if (t.kind === "rule") return ruleText(app, t.id);
  const watch = await contextRevision(app, t.id);
  return watch && JSON.stringify(watch);
}
async function playbook(app: App, id: string) {
  const c = await getContext(app, id);
  if (!c) return null;
  const space = c.spaceId ?? "personal", path = playbookPath(c);
  const row = await one<{ id: string; title: string; text: string }>(app.db, "select id,title,text from sources where space_id=? and uri=? and kind='work' and deleted_at is null", space, workUri(path));
  return row && { ...row, space, path } || null;
}
async function storedPiece(app: App, t: Target, key: string) {
  if (key === "settings") return storedText(app, t);
  const p = await playbook(app, t.id);
  return p && JSON.stringify(p);
}
function fileText(app: App, path: string, revision?: string): Text {
  const full = libraryPath(app, path);
  const text = existsSync(full) ? readFileSync(full).toString("base64") : null;
  // Keep the exact bytes as fallback (an uncommitted edit, or Git not installed).
  return { text, ...(revision && text !== null ? { revision } : {}) };
}
async function snapshot(app: App, target: Target, files: string[]): Promise<Snapshot> {
  if (target.kind === "watch" || target.kind === "rule") return { settings: { text: await storedText(app, target) } };
  if (target.kind === "playbook") return { playbook: { text: await storedPiece(app, target, "playbook") } };
  const revision = existsSync(join(app.libraryDir, ".git")) ? git(app.libraryDir, ["rev-parse", "--verify", "HEAD"]).stdout.trim() : undefined;
  return Object.fromEntries(pathsOf(target, files).map((path) => [path, fileText(app, path, revision)]));
}

/** Capture before calling the existing persistence API. No extra work for a person's own edit. */
export async function beforeBehavior(ctx: Pick<ToolContext, "app" | "runId" | "actor" | "shadow">, target: Target, files: string[] = []) {
  if (ctx.actor !== "agent" || !ctx.runId || ctx.shadow) return undefined;
  return snapshot(ctx.app, target, files);
}

type TurnInput = { coordinate?: unknown; handoff?: unknown; fromAsk?: unknown; userId?: string; conversationId?: string; messageIds?: string[] };
/** The owner's own turn in a conversation with the assistant: not a round of agents reporting back, not somebody else speaking in a group. */
async function ownerTurn(app: App, id: string) {
  const r = await one<{ input: string; output: string; trigger: string | null }>(app.db, "select input,output,trigger from runs where id=? and kind='ask'", id);
  if (!r) return null;
  // Changes affect the installation's copy. An old child can inherit a member
  // from its parent, and a host run can be doing work for a different person.
  const { userId } = await hostAccount(app);
  if (await runUser(app, id) !== userId || (await runSubjects(app, id)).beneficiaryId !== userId || !await canReadRun(app, userId, id)) return null;
  const input = json<TurnInput>(r.input, {});
  if (input.coordinate || input.handoff || (input.userId && input.userId !== userId) || !input.conversationId) return null;
  const trigger = json<RunTrigger | null>(r.trigger, null);
  if (trigger && (trigger.followUp || !["chat", "member"].includes(trigger.via) || (trigger.by && trigger.by.key !== `user:${userId}`))) return null;
  const conversationId = input.conversationId;
  if ((await findThread(app, conversationId))?.userId !== userId) return null;
  const messages = [...(input.messageIds ?? []), ...(json<{ steered?: string[] }>(r.output, {}).steered ?? [])];
  const words = await seqFlatMap(messages, id => conversationUserMessages(app, userId, conversationId, { id }));
  if (messages.length && !words.length && !input.fromAsk) return null;
  return { fromAsk: input.fromAsk, words };
}
/**
 * The owner is in the conversation this run answers: what it changed is said in the reply they are
 * reading, so the notice stays on the web (no card of its own); it is still listed and can be taken back.
 */
export const ownerPresent = async (app: App, runId: string) => !!await ownerTurn(app, runId);
/** `quote` is something the owner wrote in the messages this turn answers: the change is on their word, not the assistant's own idea. */
export async function ownerSaid(app: App, id: string | null | undefined, quote: string | undefined) {
  if (!id || !quote?.trim()) return false;
  const t = await ownerTurn(app, id);
  return !!t && !t.fromAsk && t.words.some(m => m.text.includes(quote));
}
/** The owner asked for this very thing by name. */
async function wasRequested(app: App, id: string, quote: string | undefined, target: Target, name: string) {
  return !!quote && [name, target.id].some((n) => n && quote.includes(n)) && await ownerSaid(app, id, quote);
}

const redact = (s: string) => s.replace(/^([^\n]*(?:api[-_]?key|token|secret|password|authorization|headers|env)\s*[:=]).*$/gim, "$1 [已省略]");
export function paragraphs(s: string) { return s.trim().split(/\n[ \t]*\n/).flatMap((p) => p.length <= 320 ? [p] : p.split("\n")).filter(Boolean); }
function display(value: Text, path: string) {
  if (value.text === null) return "";
  if (path === "playbook") return redact(json<{ text: string }>(value.text, { text: "" }).text);
  if (path !== "settings") {
    const text = Buffer.from(value.text, "base64").toString("utf8");
    if (text.includes("\0")) return "（非文本文件）";
    // MCP and inline scripts may carry credentials. Keep the bytes for undo; don't copy them onto cards.
    const safe = path.startsWith("_agents/") ? text.replace(/^(mcp:\s*).*?(?=^[^ \t]|$(?![\s\S]))/ms, "$1[已省略]\n") : text;
    return redact(safe);
  }
  const obj = json<Record<string, unknown>>(value.text, {});
  const parts = (obj: Record<string, unknown>, prefix = ""): string[] => Object.entries(obj).flatMap(([k, v]) => {
    if (["id", "conversation_id", "createdBy", "playbookAt", "since", "at", "confirmedAt"].includes(k)) return [];
    const key = `${prefix}${k}`;
    if (v && typeof v === "object" && !Array.isArray(v)) return parts(v as Record<string, unknown>, `${key}.`);
    // A list of steps (a rule's actions): each field of each step on its own, so a change is found in its field.
    if (Array.isArray(v) && v.length && v.every((x) => x && typeof x === "object" && !Array.isArray(x)))
      return v.flatMap((x: Record<string, unknown>, i) => parts(k === "actions" && x.type === "script" ? { ...x, code: "[已省略]" } : x, `${key}.${i + 1}.`));
    return [`${key}: ${Array.isArray(v) ? JSON.stringify(v) : v ?? ""}`];
  });
  return redact(parts(obj).join("\n\n"));
}
/** One paragraph of a file's before/after comparison. `rewrite`: a deleted paragraph and the added one that rewrites it. */
type Block = { kind: "same" | "del" | "add"; text: string; rewrite?: boolean; section?: string | null };
const HEADING = /^#{1,6}[ \t]+(.+?)[ \t#]*$/;
/** The nearest `#` heading above each paragraph (its own first line when it is one); fenced code doesn't count. */
function sectionsOf(ps: string[]) {
  let current: string | null = null, fenced = false;
  return ps.map((p) => {
    const lines = p.split("\n");
    const own = !fenced && HEADING.exec(lines[0])?.[1];
    const at = own || current;
    for (const line of lines) {
      if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
      else if (!fenced && HEADING.test(line)) current = HEADING.exec(line)![1];
    }
    return at;
  });
}
const bigrams = (s: string) => { const t = s.replace(/\s+/g, ""); return Array.from({ length: Math.max(t.length - 1, 0) }, (_, i) => t.slice(i, i + 2)); };
/** Character-bigram overlap: a paragraph counts as rewritten only when about half of it is kept. */
function similar(a: string, b: string) {
  const x = bigrams(a), y = bigrams(b);
  if (!x.length || !y.length) return false;
  const count = new Map<string, number>();
  for (const g of x) count.set(g, (count.get(g) ?? 0) + 1);
  let shared = 0;
  for (const g of y) { const n = count.get(g) ?? 0; if (n) { shared++; count.set(g, n - 1); } }
  return (2 * shared) / (x.length + y.length) >= 0.5;
}
/** Paragraph diff in document order (longest common subsequence, after the shared head and tail). */
export function diffParagraphs(a: string[], b: string[]): Block[] {
  const secA = sectionsOf(a), secB = sectionsOf(b);
  let s = 0, e = 0;
  while (s < a.length && s < b.length && a[s] === b[s]) s++;
  while (e < a.length - s && e < b.length - s && a[a.length - 1 - e] === b[b.length - 1 - e]) e++;
  const n = a.length - s - e, m = b.length - s - e;
  const steps: ["same" | "del" | "add", number, number][] = [];
  if (n * m > 4_000_000) {
    for (let i = 0; i < n; i++) steps.push(["del", s + i, -1]);
    for (let j = 0; j < m; j++) steps.push(["add", -1, s + j]);
  } else {
    const L = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = a[s + i] === b[s + j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
    let i = 0, j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && a[s + i] === b[s + j]) steps.push(["same", s + i++, s + j++]);
      else if (j >= m || (i < n && L[i + 1][j] >= L[i][j + 1])) steps.push(["del", s + i++, -1]);
      else steps.push(["add", -1, s + j++]);
    }
  }
  const out: Block[] = a.slice(0, s).map((text, i) => ({ kind: "same", text, section: secB[i] }));
  // Each run of changes: deleted paragraphs in order, each followed by the added one that rewrites it.
  for (let k = 0; k < steps.length;) {
    if (steps[k][0] === "same") { out.push({ kind: "same", text: b[steps[k][2]], section: secB[steps[k][2]] }); k++; continue; }
    const dels: number[] = [], adds: number[] = [];
    for (; k < steps.length && steps[k][0] !== "same"; k++) steps[k][0] === "del" ? dels.push(steps[k][1]) : adds.push(steps[k][2]);
    let next = 0;
    for (const i of dels) {
      const hit = adds.slice(next, next + 3).findIndex((j) => similar(a[i], b[j]));
      if (hit < 0) { out.push({ kind: "del", text: a[i], section: secA[i] }); continue; }
      for (const j of adds.slice(next, next + hit)) out.push({ kind: "add", text: b[j], section: secB[j] });
      const j = adds[next + hit];
      out.push({ kind: "del", text: a[i], rewrite: true, section: secA[i] }, { kind: "add", text: b[j], rewrite: true, section: secB[j] });
      next += hit + 1;
    }
    for (const j of adds.slice(next)) out.push({ kind: "add", text: b[j], section: secB[j] });
  }
  for (let i = a.length - e; i < a.length; i++) out.push({ kind: "same", text: a[i], section: secB[b.length - (a.length - i)] });
  return out;
}

/** Card wording drops Markdown marks: a line of what changed, not its source. */
function plain(s: string, n: number) {
  const t = s.replace(/```[^\n]*\n?/g, "").replace(/!\[[^\]]*\]\([^)]*\)/g, "").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^[ \t]*(?:#{1,6}[ \t]+|>[ \t]?|[-*+][ \t]+(?:\[[ xX]\][ \t]+)?|\d+[.)][ \t]+)/gm, "").replace(/(\*\*|__|~~|`)/g, "").replace(/(^|[^\w*])\*([^*\n]+)\*/g, "$1$2");
  return oneline(t, n) || "（空白）";
}
const fileLabel = (t: Target, path: string) =>
  path === "settings" ? "设置" : path === "playbook" ? "经验" : path.startsWith(`_skills/${t.id}/`) ? path.slice(`_skills/${t.id}/`.length)
    : path === `_agents/${t.id}.md` ? "档案文件" : path === `_roles/${t.id}.md` ? "角色说明文件" : path === `_roles/${t.id}.overlay.yaml` ? "挂载设置" : path;
/** What a setting is called on a card (the full comparison keeps the key): the usual ones of rules and 关注. */
const KEY_NAMES: Record<string, string> = { name: "名字", description: "说明", enabled: "开关", judge: "判断方式", conditions: "条件", note: "说明", "trigger.event": "触发", "trigger.cron": "定时", "trigger.once": "触发一次", "trigger.waitMinutes": "等几分钟", "trigger.unless": "例外",
  status: "状态", chats: "看哪些群", spec: "交给", "settings.note": "关注说明", "settings.recognize": "什么时候开始", "settings.knobs.reply": "回复方式", "settings.knobs.batchMinutes": "攒几分钟处理一次" };
const STEP_FIELDS: Record<string, string> = { type: "动作", task: "任务", spec: "交给", reply: "回复方式", to: "发到", name: "名字", ai: "用的 AI", "ai.profile": "用的 AI", "ai.model": "模型", probes: "预查", firstLook: "帮你回复", firstTo: "第一条发到", urgent: "加急", minutes: "等几分钟", question: "判断的问题", runAs: "以谁的身份", space: "空间", fullAccess: "完全权限" };
function keyName(key: string) {
  const step = /^actions\.(\d+)\.([\w.-]+)$/.exec(key);
  if (step) return `第 ${step[1]} 步的${STEP_FIELDS[step[2]] ?? step[2]}`;
  return KEY_NAMES[key] ?? key;
}
const KEY = /^([\w.-]+):\s/;
/** The setting a paragraph belongs to: its own key, or the key of the paragraph it continues (a value with blank lines). */
function keyOf(blocks: Block[], at: number) {
  for (let i = at; i >= 0; i--) {
    if (blocks[i].kind !== blocks[at].kind && blocks[i].kind !== "same") continue;
    const k = KEY.exec(blocks[i].text)?.[1];
    if (k) return { key: k, own: i === at };
  }
  return null;
}
/** Structured text gets a summary by section; settings, YAML and JSON line by line. */
const code = (path: string) => path === "settings" || /\.(ya?ml|json)$/.test(path);
const structured = (path: string, blocks: Block[]) => !code(path) && blocks.some((b) => b.section);
function counts(blocks: Block[]) {
  const rewrite = blocks.filter((b) => b.kind === "add" && b.rewrite).length;
  return { removed: blocks.filter((b) => b.kind === "del" && !b.rewrite).length, added: blocks.filter((b) => b.kind === "add" && !b.rewrite).length, rewrite };
}

type FileView = { path: string; name: string; status: "added" | "removed" | "changed"; counts: ReturnType<typeof counts>; blocks: Block[] };
function fileViews(change: Pick<Change, "target" | "files">): FileView[] {
  return Object.entries(change.files).filter(([path]) => !path.startsWith("_roles/.base/")).map(([path, { before, after }]) => {
    const blocks = diffParagraphs(paragraphs(display(before, path)), paragraphs(display(after, path)));
    return { path, name: fileLabel(change.target, path), status: before.text === null ? "added" : after.text === null ? "removed" : "changed", counts: counts(blocks), blocks };
  });
}

/**
 * A text before and after, as the comparison shows one file: for what is compared without being a
 * stored change (a proposal against what is in use now). Null stands for “not there”.
 */
export function textComparison(name: string, before: string | null, after: string | null, format: "md" | "text" = "md") {
  const blocks = diffParagraphs(paragraphs(redact(before ?? "")), paragraphs(redact(after ?? "")));
  return { path: name, name, status: before === null ? "added" as const : after === null ? "removed" as const : "changed" as const, format, counts: counts(blocks),
    blocks: blocks.map(({ kind, text, rewrite }) => ({ kind, text, ...(rewrite ? { rewrite } : {}) })) };
}

/** A setting value this long or shorter is shown whole, old → new. */
const SHORT = 60;
/** Places named in the host's stand-in summary; the rest is a count. */
const NAMED = 4;
/**
 * Where one file changed, a few words each: the sections of a text; the settings of a rule or 关注 (a
 * short value as old → new, a long text by its name only). Nothing for a file without either.
 */
function touchedIn(f: FileView): string[] {
  const changed = f.blocks.filter((b) => b.kind !== "same" && !(b.kind === "del" && b.rewrite));
  if (structured(f.path, f.blocks)) return [...new Set(changed.map((b) => (b.section ? `「${plain(b.section, 24)}」` : "开头")))];
  if (f.path !== "settings") return [];
  const by = new Map<string, Block[]>();
  for (const b of changed) {
    const key = keyOf(f.blocks, f.blocks.indexOf(b))?.key ?? "";
    by.set(key, [...(by.get(key) ?? []), b]);
  }
  const out: string[] = [];
  for (const [key, bs] of by) {
    // A setting without a name here is the host's own bookkeeping (ids, where it delivers): named only when nothing else changed.
    if (!key || !(key in KEY_NAMES || /^actions\.\d+\./.test(key))) continue;
    const name = keyName(key);
    const value = (t: string) => (t.startsWith(`${key}: `) ? t.slice(key.length + 2) : t);
    const b = bs[0], old = b.rewrite ? f.blocks[f.blocks.indexOf(b) - 1].text : "";
    if (bs.length === 1 && KEY.exec(b.text)?.[1] === key && value(b.text).length <= SHORT && value(old).length <= SHORT)
      out.push(b.rewrite ? `${name} ${oneline(value(old), SHORT)} → ${oneline(value(b.text), SHORT)}` : b.kind === "del" ? `去掉了${name}` : `${name}设为 ${oneline(value(b.text), SHORT)}`);
    else out.push(name);
  }
  return out.length || !by.size ? out : ["其他设置"];
}
const some = (list: string[], join: string, unit: string) => (list.length > NAMED ? `${list.slice(0, NAMED).join(join)}等 ${list.length} ${unit}` : list.join(join));
/** The host's stand-in when the agent did not say what will differ: where the change is, in one sentence. Never counts of paragraphs or lines of code. */
function touched(change: Pick<Change, "target" | "files">) {
  const files = fileViews(change);
  const settings = files.find((f) => f.path === "settings");
  if (settings) {
    const at = touchedIn(settings);
    return at.length ? `改了：${some(at, "；", "项")}。` : "只有不显示的内容（密钥、脚本）有变化。";
  }
  const parts = files.map((f) => {
    if (f.status === "added") return `新加了 ${plain(f.name, 40)}`;
    if (f.status === "removed") return `删掉了 ${plain(f.name, 40)}`;
    const at = touchedIn(f);
    if (!at.length) return f.blocks.some((b) => b.kind !== "same") ? plain(f.name, 40) : "";
    return files.length > 1 ? `${plain(f.name, 40)} 的${some(at, "", "处")}` : some(at, "", "处");
  }).filter(Boolean);
  return parts.length ? `改到的地方：${some(parts, "；", "个文件")}。` : "只有格式、段落顺序或不显示的内容（密钥、脚本）有变化。";
}

const whole = (t: Target) => ["skill", "agent", "rule", "watch", "playbook"].includes(t.kind);
const created = (c: Pick<Change, "target" | "files">) => whole(c.target) && Object.values(c.files).every((d) => d.before.text === null);
const removed = (c: Pick<Change, "target" | "files">) => whole(c.target) && Object.values(c.files).every((d) => d.after.text === null);
const sentence = (s: string) => (/[。！？.!?）)]$/.test(s) ? s : `${s}。`);
/** The front matter of a skill's or profile's own file as it is after the change. */
function manifest(c: Pick<Change, "target" | "files">) {
  const path = c.target.kind === "skill" ? `_skills/${c.target.id}/SKILL.md` : c.target.kind === "agent" ? `_agents/${c.target.id}.md` : "";
  const text = c.files[path]?.after.text;
  if (!text) return null;
  try { return splitFrontmatter(Buffer.from(text, "base64").toString("utf8")).meta; } catch { return null; }
}
/** What a new thing says it is for: a skill's or profile's description, a rule's, a 关注's note. */
function described(c: Pick<Change, "target" | "files">) {
  const m = manifest(c);
  if (m) return typeof m.description === "string" ? m.description : "";
  const obj = json<{ description?: string; settings?: { note?: string } }>(c.files.settings?.after.text ?? null, {});
  return c.target.kind === "rule" ? obj.description ?? "" : c.target.kind === "watch" ? obj.settings?.note ?? "" : "";
}
/** “以后会有什么不同” when the agent left it out: what a new thing is for (its own description), or where an existing one changed. */
function standIn(c: Pick<Change, "target" | "files">) {
  if (removed(c)) return "已经删掉，以后不会再用到它。";
  if (created(c)) {
    const d = oneline(redact(described(c)), 300);
    if (d) return sentence(d);
    if (c.target.kind === "playbook") return "第一次整理出这个关注的处理经验：以后按它判断要不要回、怎么回。";
    return "还没有一句话说明它是做什么的，内容在完整对照里。";
  }
  // A rule is saved with its whole description each time: that says what it does now; short settings add old → new.
  const rule = c.target.kind === "rule" ? oneline(redact(described(c)), 300) : "";
  const where = touched(c);
  return rule ? `现在是：${sentence(rule)}${where.includes(" → ") ? where : ""}` : where;
}
const ruleEnabled = (settings?: string | null) => json<{ enabled?: boolean }>(settings, {}).enabled;
/** Skip a queued notice when its undo would overwrite a newer rule. Firings do not change ruleText. */
export async function ruleNoticeStop(app: App, { userId, askId }: { userId: string; askId?: string }) {
  if (!askId) return null;
  const row = await one<{ context: string; status: string }>(app.db, "select context, status from asks where id=? and user_id=?", askId, userId);
  const { handler, change } = json<Stored>(row?.context, {});
  if (handler !== BEHAVIOR_CHANGE || change?.target.kind !== "rule") return null;
  if (row?.status !== "pending") return "这次规则改动已处理";
  const saved = change.files.settings?.after.text, current = await ruleText(app, change.target.id);
  if (current === saved) return null;
  if (!current) return "这条规则已删除";
  if (ruleEnabled(saved) === false && ruleEnabled(current)) return "这条规则已启用";
  return "这条规则后来又改过";
}

/** What the run was, in the owner's words: a conversation of theirs, a rule's handling, a job of the host's (which names itself). Never the run's raw input. */
async function sourceOf(app: App, runId: string) {
  const r = await one<{ kind: string; title: string; trigger: string | null; input: string }>(app.db, "select kind, title, trigger, input from runs where id=?", runId);
  if (!r) return "助手的一次处理";
  const t = json<RunTrigger | null>(r.trigger, null);
  if (t?.via === "rule" && t.source) return `规则「${oneline(t.source.name, 30)}」的一次处理`;
  if (r.kind === "dream") return "夜间整理（做梦）时提炼的";
  if (t?.via === "schedule" && t.source) return `定时的「${oneline(t.source.name, 30)}」`;
  if (t?.via === "mention") return `${t.by?.name ? oneline(t.by.name, 20) : "有人"}找你那次的处理`;
  if (r.kind === "profile-review") return `对「${oneline(String(json<{ target?: string }>(r.input, {}).target ?? ""), 30)}」最近工作的复盘`;
  if (r.kind === "front") return "前台回应";
  if (t?.via === "chat" || r.kind === "ask") {
    const who = t?.by && t.by.key !== `user:${OWNER}` ? oneline(t.by.name, 20) : "你";
    return json<{ fromAsk?: unknown }>(r.input, {}).fromAsk ? `${who}回答助手的提问之后` : `${who}和助手的对话`;
  }
  return oneline(r.title, 40) || "助手的一次后台处理";
}

/** The text a change left in a skill, as the fingerprint the owner's 撤回 is remembered by; null when it did not change the text (its other files, its description). */
function skillVersion(c: Pick<Change, "target" | "files">) {
  const d = c.files[`_skills/${c.target.id}/SKILL.md`];
  const body = (text: string | null | undefined) => { try { return text ? splitFrontmatter(Buffer.from(text, "base64").toString("utf8")).body.trim() : null; } catch { return null; } };
  const after = body(d?.after.text);
  return after === null || after === body(d?.before.text) ? null : contentVersion(after);
}

/** Later writes folded into a notice that are spelled out; earlier ones are in the full comparison. */
const LATER_SHOWN = 3;
/** Put the effect first for the digest, then the reason, later changes and a link to the comparison. */
function changeText(change: Change, notes: Note[], link: string | null) {
  const [first, ...later] = notes;
  const ask = created(change) ? "为什么建" : removed(change) ? "为什么删" : "为什么改";
  const why = (n: Note) => (n.reason ? `${ask}：${n.reason}（${n.source}）` : `起因：${n.source}。`);
  const parts = [first.effect, why(first)];
  if (later.length) {
    const shown = later.slice(-LATER_SHOWN);
    parts.push([`之后又改了 ${later.length} 次：`, ...(later.length > shown.length ? [`- 前 ${later.length - shown.length} 次在完整对照里`] : []),
      ...shown.map((n) => (n.reason ? `- ${oneline(n.effect, 300).replace(/。$/, "")}（${n.reason}）` : `- ${oneline(n.effect, 300)}`))].join("\n"));
  }
  const state = removed(change) ? "已经删掉，不用处理；想留着"
    : change.target.kind === "rule" ? `保存时规则${ruleEnabled(change.files.settings?.after.text) ? "已启用" : "未启用"}。如需还原，`
    : manifest(change)?.status === "draft" ? "现在是草稿、还没用上，不用处理；不想要" : "已经生效，不用处理；觉得不对";
  parts.push(`${state} ${UNDO_DAYS} 天内可以撤回。${link ? `[看完整对照](${link})` : ""}`);
  return parts.join("\n\n");
}

/** Where a thing the assistant may change is shown on the web. */
export function targetLink(kind: Target["kind"], id: string) {
  const q = encodeURIComponent(id);
  return { skill: `#/agents?tab=skills&name=${q}`, agent: `#/agents?tab=agents&name=${q}`, role: `#/agents?tab=agents&role=${q}`, "skill-groups": "#/agents?tab=skills",
    rule: `#/rules?id=${q}`, watch: `#/listen/${q}?tab=settings`, playbook: `#/listen/${q}?tab=lessons` }[kind];
}
/** “现在的全文”: the page that shows this thing now; none for something deleted. */
function currentLink(change: Change) {
  const { kind, id } = change.target, q = encodeURIComponent(id);
  if (Object.values(change.files).every((d) => d.after.text === null)) return null;
  return { skill: `#/agents?tab=skills&name=${q}`, agent: `#/agents?tab=agents&name=${q}`, role: `#/agents?tab=agents&role=${q}`, "skill-groups": "#/agents?tab=skills",
    rule: `#/rules?id=${q}`, watch: `#/listen/${q}?tab=settings`, playbook: `#/listen/${q}?tab=lessons` }[kind];
}

/** A profile review's change that took effect through this notice (agents/proposals.ts): taking the notice back takes it back too. */
export type ReviewRef = { id: string; target: string; mounted: boolean };
type Stored = { handler?: string; change?: Change; changeKey?: string; title?: string; name?: string; notes?: Note[]; notificationId?: string; proposals?: ReviewRef[]; /** The entry of 进化 this change continues (evolution-follow.ts). */ follows?: string; /** Who took it back. */ undone?: string; /** Notices made before `notes`. */ runTitle?: string; reason?: string };

/**
 * The full comparison for the question's page (`#/ui/<askId>`): what the notice said, then every
 * paragraph of every file, already through `display()` (decoded, settings spread out, keys and MCP
 * sections left out). `undo`: which option takes it back (-1: none). Null for other asks.
 */
export async function behaviorChangeView(app: App, askId: string, reader?: ToolContext) {
  const row = await one<{ question: string; options: string; context: string | null }>(app.db, "select question, options, context from asks where id=?", askId);
  const ctx = json<Stored>(row?.context ?? null, {});
  if (!row || ctx.handler !== BEHAVIOR_CHANGE || !ctx.change) return null;
  const { change } = ctx;
  if (reader) {
    const { userId, spaces } = reader, { target, runIds } = change;
    if (!runIds.length) return null;
    for (const id of runIds) {
      const run = await cardRunAccount(app, id);
      if (run?.userId !== userId || !await canReadRun(app, userId, id) || (spaces && run.spaceId && !spaces.includes(run.spaceId))) return null;
    }
    if (target.kind === "skill") {
      if (!await can(app, userId, "agents.manage") || (await hiddenSkills(reader))?.has(target.id)) return null;
      if (Object.keys(change.files).some(path => !path.startsWith(`_skills/${target.id}/`) || path.endsWith(BROWSER_STEPS_FILE))) return null;
    } else if (target.kind === "rule") {
      const rule = await findRule(app, target.id);
      if (!rule || (rule.spaceId && spaces && !spaces.includes(rule.spaceId)) || !await can(app, userId, "rules.edit", rule.spaceId)) return null;
    } else if (target.kind === "watch" || target.kind === "playbook") {
      const watch = await getContext(app, target.id);
      if (watch?.userId !== userId || !await can(app, userId, "listen.own") ||
          (watch.spaceId && ((spaces && !spaces.includes(watch.spaceId)) || !await can(app, userId, "space.read", watch.spaceId)))) return null;
    } else return null;
  }
  // Cards sent before these fields were stored: the title and reason are in the question text.
  const title = ctx.title ?? row.question.split(/\n[ \t]*\n/)[0].trim();
  const reason = ctx.notes?.at(-1)?.reason ?? ctx.reason ?? /^原因：(.*)$/m.exec(row.question)?.[1]?.replace(/（合并 \d+ 次运行的改动）$/, "") ?? null;
  return {
    title, runTitle: ctx.runTitle ?? null, reason, runs: change.runIds.length, explicit: change.explicit,
    notes: (ctx.notes ?? []).map(({ effect, reason, source, at }) => ({ effect, reason: reason ?? null, source, at })),
    undo: json<{ label: string }[]>(row.options, []).findIndex((o) => o.label === UNDO), undoDays: UNDO_DAYS,
    target: { kind: change.target.kind, label: label[change.target.kind], name: ctx.name ?? change.target.id },
    current: currentLink(change),
    files: fileViews(change).map(({ path, name, status, counts, blocks }) => ({ path, name, status, format: code(path) ? "text" : "md", counts, blocks: blocks.map(({ kind, text, rewrite }) => ({ kind, text, ...(rewrite ? { rewrite } : {}) })) })),
  };
}

/** Who makes changes, in the few kinds the owner tells apart (the 进化 list and its filter, the mark on a skill). */
export const ORIGINS = {
  review: "复盘", dream: "做梦", chat: "对话里的助手", "watch-coach": "关注经验", "skill-organizer": "技能整理", rule: "规则触发的处理", heartbeat: "巡检", mention: "有人找你的处理", schedule: "定时任务", background: "后台处理",
} as const;
export type Origin = { key: keyof typeof ORIGINS; name: string };
const origin = (key: keyof typeof ORIGINS): Origin => ({ key, name: ORIGINS[key] });
/** A run as one of ORIGINS: by what it is (`runs.kind`), then by how it was started (`trigger.via`). */
export function originOf(runKind: string | null, via: string | null): Origin {
  if (runKind === "profile-review") return origin("review");
  if (runKind === "dream") return origin("dream");
  if (runKind === "listen-coach") return origin("watch-coach");
  if (runKind === "skill-organize") return origin("skill-organizer");
  if (runKind === "heartbeat") return origin("heartbeat");
  if (via === "rule") return origin("rule");
  if (via === "mention" || runKind === "mention") return origin("mention");
  if (via === "chat" || runKind === "ask") return origin("chat");
  if (via === "schedule") return origin("schedule");
  return origin("background");
}

export type ChangeRow = {
  askId: string; at: string; title: string; by: Origin;
  /** Made new, deleted, or changed (a skill, profile, rule or 关注 as a whole; the rest only ever change). */
  verb: "created" | "removed" | "changed";
  /** The owner asked for it in so many words in the conversation that made it; else the assistant's own idea. */
  asked: boolean; target: { kind: Target["kind"]; id: string; label: string; name: string };
  /** What differs (the first write's words; "" for a notice made before they were kept), how many writes it stands for, and what the latest came from. */
  effect: string; reason: string | null; writes: number; source: string | null; review: boolean;
  /** The runs that made it (evidence), and what the first of them was: its kind and how it was started. */
  runs: string[]; runKind: string | null; via: string | null;
  /** open: can still be taken back (`daysLeft`); undone: taken back; kept: it stayed; reverted: the assistant itself put it back. */
  state: "open" | "undone" | "kept" | "reverted"; daysLeft: number;
};
/**
 * The assistant's recent changes to one thing, to one kind of thing, or around one profile (the
 * profile's own file and what its reviews changed), newest first: where the owner looks back at them
 * after the notice is gone. Each opens its full comparison at `#/ui/<askId>`.
 */
export async function recentChanges(app: App, filter: { kind?: Target["kind"]; id?: string; profile?: string; since?: string; askId?: string }, limit = 30): Promise<ChangeRow[]> {
  const where: string[] = [], args: string[] = [];
  if (filter.since) { where.push("created_at >= ?"); args.push(filter.since); }
  if (filter.askId) { where.push("id = ?"); args.push(filter.askId); }
  if (filter.profile) {
    where.push("(json_extract(context,'$.changeKey') in (?, ?) or exists (select 1 from json_each(context,'$.proposals') p where json_extract(p.value,'$.target')=?))");
    args.push(`agent:${filter.profile}`, `role:${filter.profile}`, filter.profile);
  } else if (filter.kind && filter.id) { where.push("json_extract(context,'$.changeKey')=?"); args.push(`${filter.kind}:${filter.id}`); }
  else if (filter.kind) { where.push("json_extract(context,'$.changeKey') like ?"); args.push(`${filter.kind}:%`); }
  const rows = await all<{ id: string; status: string; result: string | null; created_at: string; key: string | null; title: string | null; name: string | null; notes: string | null; refs: number; undone: string | null; lapsed: string | null; runs: string | null; run_kind: string | null; via: string | null; had: number; has: number; asked: number | null }>(app.db,
    `select id, status, result, created_at, json_extract(context,'$.changeKey') key, json_extract(context,'$.title') title, json_extract(context,'$.name') name, json_extract(context,'$.notes') notes,
      json_extract(context,'$.change.explicit') asked,
      (select count(*) from json_each(asks.context,'$.change.files') f where json_type(f.value,'$.before.text') = 'text') had, (select count(*) from json_each(asks.context,'$.change.files') f where json_type(f.value,'$.after.text') = 'text') has,
      coalesce(json_array_length(context,'$.proposals'), 0) refs, json_extract(context,'$.undone') undone, json_extract(context,'$.lapsed') lapsed, json_extract(context,'$.change.runIds') runs,
      (select r.kind from runs r where r.id = json_extract(asks.context,'$.change.runIds[0]')) run_kind, (select json_extract(r.trigger,'$.via') from runs r where r.id = json_extract(asks.context,'$.change.runIds[0]')) via
     from asks where user_id='owner' and json_extract(context,'$.handler')=?${where.map((w) => ` and ${w}`).join("")} order by created_at desc, id desc limit ?`, BEHAVIOR_CHANGE, ...args, limit);
  return rows.flatMap((r) => {
    const at = (r.key ?? "").indexOf(":"), kind = (r.key ?? "").slice(0, at) as Target["kind"];
    if (at < 0 || !(kind in label)) return [];
    const notes = json<Note[]>(r.notes, []);
    const state = r.status === "pending" ? "open" : r.undone || r.result?.startsWith("本人撤回") ? "undone" : r.status === "cancelled" && !r.lapsed ? "reverted" : "kept";
    return [{
      askId: r.id, at: r.created_at, title: r.title ?? `${label[kind]}「${(r.key ?? "").slice(at + 1)}」更新了`, by: originOf(r.run_kind, r.via),
      verb: !whole({ kind, id: "" }) ? "changed" : !r.had ? "created" : !r.has ? "removed" : "changed", asked: !!r.asked, target: { kind, id: (r.key ?? "").slice(at + 1), label: label[kind], name: r.name ?? (r.key ?? "").slice(at + 1) },
      effect: notes[0]?.effect ?? "", reason: notes[0]?.reason ?? null, writes: Math.max(notes.length, 1), source: notes.at(-1)?.source ?? null, review: r.refs > 0,
      runs: json<string[]>(r.runs, []), runKind: r.run_kind, via: r.via,
      state, daysLeft: state === "open" ? Math.max(Math.ceil((Date.parse(r.created_at) + UNDO_DAYS * 86400_000 - Date.now()) / 86400_000), 0) : 0,
    }];
  });
}

export type SkillMark = { by: Origin; asked: boolean; at: string; verb: "created" | "changed"; /** Days left to take it back; null once it stays. */ daysLeft: number | null; askId: string };
/**
 * The mark on a skill the assistant made or changed: for each skill whose text now is what the
 * newest of the assistant's changes still standing left there, who made that change, when, and
 * whether it can still be taken back. No mark once somebody (the owner by hand) wrote over it.
 */
export async function skillMarks(app: App) {
  const marks = new Map<string, SkillMark>(), seen = new Set<string>();
  const body = (raw: string) => { try { return splitFrontmatter(raw).body.trim(); } catch { return raw.trim(); } };
  for (const c of await recentChanges(app, { kind: "skill" }, 1000)) {
    const name = c.target.id;
    // Taken back: the text went to what was there before, which an earlier change may have left.
    if (seen.has(name) || c.state === "undone" || c.state === "reverted" || c.verb === "removed") continue;
    seen.add(name);
    const path = `_skills/${name}/SKILL.md`;
    const left = await one<{ text: string | null; had: string | null }>(app.db, "select json_extract(context, ?) text, json_type(context, ?) had from asks where id = ?", `$.change.files."${path}".after.text`, `$.change.files."${path}"`, c.askId);
    let now: string;
    try { now = readFileSync(libraryPath(app, path), "utf8"); } catch { continue; }
    // A change of its other files only leaves SKILL.md as it was.
    if (left?.had && (left.text === null || body(Buffer.from(left.text, "base64").toString("utf8")) !== body(now))) continue;
    marks.set(name, { by: c.by, asked: c.asked, at: c.at, verb: c.verb === "created" ? "created" : "changed", daysLeft: c.state === "open" ? c.daysLeft : null, askId: c.askId });
  }
  return marks;
}

/**
 * A change nobody took back in `UNDO_DAYS` days stays: its notice closes (the Feishu card loses its
 * button and says “已保留”, not “已失效”), and it never counted as something waiting on the owner. Called at start and with each new change.
 */
export async function settleOldChanges(app: App, at = Date.now()) {
  const cutoff = new Date(at - UNDO_DAYS * 86400_000).toISOString();
  const ids = await seqFilter((await all<{ id: string }>(app.db, "select id from asks where status='pending' and created_at < ? and json_extract(context,'$.handler')=?", cutoff, BEHAVIOR_CHANGE))
    .map((a) => a.id), (id) => lapseAsk(app, id, `过了 ${UNDO_DAYS} 天没有撤回`, "已保留"));
  if (ids.length) await run(app.db, `update notifications set read_at=coalesce(read_at, ?), context=json_remove(context,'$.held') where json_extract(context,'$.askId') in (${ids.map(() => "?").join(",")})`, now(), ...ids);
  return ids.length;
}

/** The agent's own words for the notice: kept as written, without blank runs, keys, or a lone list mark. */
function said(text: string | undefined, max: number) {
  const t = redact(text ?? "").replace(/\r/g, "").replace(/\n{3,}/g, "\n\n").trim();
  return truncate(t.includes("\n") ? t : t.replace(/^[-*+][ \t]+/, ""), max);
}

/**
 * After the existing persistence API: tell the owner what the assistant changed about how it works —
 * a notice with one action (撤回), nothing to answer: `later`, or only on the web when the owner is in
 * the conversation that made the change (ownerPresent). A write to the same thing while its
 * notice still waits for its time of day, or within an hour of it, goes into that notice (the card
 * already in Feishu is redrawn in place), so a skill made and then touched up is one notice.
 */
export async function noteBehavior(ctx: Pick<ToolContext, "app" | "runId" | "actor" | "shadow">, target: Target, name: string, before: Snapshot | undefined, words: Words = {}, files: string[] = [],
  /** `reviews`: the profile review's changes behind this write. `quiet`: no notice of its own (the caller tells the owner about several at once); it is still listed and can be taken back. */
  opts: { reviews?: ReviewRef[]; quiet?: boolean } = {}): Promise<string | undefined> {
  if (!before || !ctx.runId) return;
  const { app, runId } = ctx;
  const after = await snapshot(app, target, files);
  const delta = Object.fromEntries(Object.entries(after).filter(([p, v]) => v.text !== (before[p] ?? absent).text).map(([p, v]) => [p, { before: before[p] ?? absent, after: v }]));
  if (!Object.keys(delta).length) return;
  await settleOldChanges(app);
  const key = `${target.kind}:${target.id}`;
  const { userId } = await hostAccount(app);
  const prior = await one<{ id: string; context: string; created_at: string }>(app.db, `select id, context, created_at from asks where status='pending' and user_id=?
    and json_extract(context,'$.handler')=? and json_extract(context,'$.changeKey')=? order by created_at desc limit 1`, userId, BEHAVIOR_CHANGE, key);
  const old = prior ? json<Stored>(prior.context, {}) : null;
  const notice = !prior ? undefined : old?.notificationId
    ? await one<{ id: string; held: number | null; urgency: string | null }>(app.db, "select id, json_extract(context,'$.held') held, json_extract(context,'$.urgency') urgency from notifications where id=? and user_id=?", old.notificationId, userId)
    : await one<{ id: string; held: number | null; urgency: string | null }>(app.db, "select id, json_extract(context,'$.held') held, json_extract(context,'$.urgency') urgency from notifications where user_id=? and json_extract(context,'$.askId')=? order by at desc limit 1", userId, prior.id);
  // Said in the reply the owner is reading: the notice is for looking back on the web, not a card of its own.
  const present = await ownerPresent(app, runId);
  // A write the owner was not there for does not disappear into a notice that never went out.
  const open = !!prior && !!notice && (notice.held === 1 || Date.now() - Date.parse(old?.notes?.[0]?.at ?? prior.created_at) <= MERGE_MS) && (present || notice.urgency !== "silent");
  const explicit = await wasRequested(app, runId, words.owner_request, target, name);
  const change: Change = { target, files: delta, runIds: [runId], explicit };
  // 接着改 (evolution-follow.ts): a change the owner asked for from an entry of 进化 is a change of its own, with its own
  // 撤回 — never folded into the entry it continues, nor into a notice that continues something else.
  const follows = await followedFor(app, runId, key) ?? undefined;
  // Don't merge across an intervening edit on the same file/setting (for example a manual edit).
  const merge = open && !!old?.change && (old.follows ?? null) === (follows ?? null) && Object.entries(old.change.files).every(([p, d]) => (before[p] ?? fileText(app, p)).text === d.after.text);
  if (merge && old?.change) {
    change.runIds = [...new Set([...old.change.runIds, runId])];
    change.explicit &&= old.change.explicit;
    change.files = { ...old.change.files, ...Object.fromEntries(Object.entries(delta).map(([p, d]) => [p, { ...d, before: old.change!.files[p]?.before ?? d.before }])) };
    change.files = Object.fromEntries(Object.entries(change.files).filter(([, d]) => d.before.text !== d.after.text));
  }
  if (!Object.keys(change.files).length) {
    // Back to where it started: nothing left to tell. A notice still waiting is dropped; one already sent closes.
    if (prior) await cancelAsk(app, prior.id, "后来又改回了原样");
    if (notice) await run(app.db, "delete from notifications where id=? and json_extract(context,'$.held')=1", notice.id);
    // One already told, taken back while the owner was not there: the closed card alone would go unnoticed.
    if (prior && notice && !notice.held && !present) await notifyRecurring(app, `change-back:${key}`, { userId, title: `${label[target.kind]}「${oneline(name, 30)}」的改动撤回了`,
      body: `${await sourceOf(app, runId)}把它改回了原样，之前告诉过你的那次改动不再生效。`, link: `#/ui/${prior.id}`, runId, urgency: "later", plain: true }, { hours: 24 });
    return;
  }
  const effect = said(words.change_effect, 600), reason = oneline(redact(words.change_reason ?? ""), 300);
  const note: Note = {
    runId, at: now(), effect: effect || standIn({ target, files: delta }), ...(effect ? {} : { auto: true }), ...(reason ? { reason } : {}),
    source: explicit && words.owner_request ? `你说的“${oneline(redact(words.owner_request), 120)}”` : await sourceOf(app, runId),
  };
  const earlier: Note[] = !merge || !old?.change ? [] : old.notes ?? [{ runId: old.change.runIds[0] ?? runId, at: prior!.created_at, effect: standIn(old.change), auto: true, ...(old.reason ? { reason: old.reason } : {}), source: await sourceOf(app, old.change.runIds[0] ?? runId) }];
  const last = earlier.at(-1);
  // The same run saving again with the same words is not “改了两次”.
  const notes = last && last.runId === note.runId && last.effect === note.effect && last.reason === note.reason ? earlier : [...earlier, note];
  // A short, whole title: what and that it changed. What differs and why go in the body.
  const what = `${label[target.kind]}「${oneline(name, 30)}」`;
  const verb = created(change) ? "新建了" : removed(change) ? "删除了" : null;
  const title = change.explicit ? `按你说的${verb ?? "改了"}${what}` : verb ? `${verb}${what}` : `${what}更新了`;
  const proposals = [...(merge ? old?.proposals ?? [] : []), ...(opts.reviews ?? [])];
  const context = { handler: BEHAVIOR_CHANGE, notificationOnly: true, changeKey: key, change, title, name, notes, ...(proposals.length ? { proposals } : {}), ...(follows ? { follows } : {}) };
  const askId = merge && prior ? prior.id : (await createAsk(app, { runId: null, conversationId: null, userId, question: title, options: [{ label: UNDO, style: "default" }], allowText: false, context })).id;
  // A proposal that waited for the owner gives way to the version they asked for here.
  if (follows) await closeRevised(app, follows);
  // The web list opens in-app addresses; the shared ask body needs an absolute web address.
  const body = changeText(change, notes, `#/ui/${askId}`);
  const web = uiLink(app, askId);
  const comparison = changeText(change, notes, /^https?:/.test(web) ? web : null);
  const question = `${title}\n\n${comparison}`, ui = JSON.stringify({ head: { title }, body: comparison });
  if (merge && prior && notice) {
    await run(app.db, "update asks set context=?, ui=? where id=?", JSON.stringify({ ...context, notificationId: notice.id }), ui, askId);
    // Read while it waited for its time of day: it says more now, so it still goes out then.
    await run(app.db, "update notifications set title=?, body=?, read_at=case when json_extract(context,'$.held')=1 then null else read_at end where id=?", title, body, notice.id);
    // The card already in Feishu, if it went out, is redrawn in place: no second message.
    void dbTurn(() => reviseAsk(app, askId, question)).catch(() => {}); await dbBegun();
    return askId;
  }
  await run(app.db, "update asks set question=?, ui=? where id=?", question, ui, askId);
  if (opts.quiet) return askId;
  const n = await notify(app, { userId, title, body, askId, runId, urgency: present ? "silent" : "later", link: `#/ui/${askId}` });
  await run(app.db, "update asks set context=json_set(context,'$.notificationId',?) where id=?", n.id, askId);
  return askId;
}

async function verifyCurrent(app: App, change: Change) {
  const { target, files } = change;
  const prefix = `_skills/${target.id}/`;
  if (target.kind === "skill" && files[`${prefix}SKILL.md`]?.before.text === null &&
      listSkillFiles(app, target.id).some((f) => f.type === "file" && !files[`${prefix}${f.path}`]))
    throw new HttpError(409, "这个技能后来加过文件，不能撤回它的创建");
  for (const [p, { after }] of Object.entries(files)) {
    const current = p === "settings" || p === "playbook" ? await storedPiece(app, target, p) : fileText(app, p).text;
    if (current !== after.text) throw new HttpError(409, "这份设置后来又改过，不能用这次撤回覆盖更新的内容");
  }
}

async function restore(app: App, { target, files }: Change) {
  if (target.kind === "rule") {
    const prior = files.settings.before.text;
    if (prior === null) await deleteRule(app, target.id);
    else await saveRule(app, JSON.parse(prior), "user", OWNER);
    for (const a of await all<{ id: string }>(app.db, "select id from asks where status='pending' and json_extract(context,'$.handler')='rule-enable' and json_extract(context,'$.ruleId')=?", target.id))
      await cancelAsk(app, a.id, "本人撤回了规则改动");
    return;
  }
  if (target.kind === "watch") {
    await restoreContextRevision(app, target.id, JSON.parse(files.settings.before.text ?? "null"));
    return;
  }
  if (target.kind === "playbook") {
    const prior = json<Awaited<ReturnType<typeof playbook>>>(files.playbook.before.text, null);
    const base = prior && await workBase(app, prior.space, prior.path);
    const current = await playbook(app, target.id);
    if (prior) await writeWorkFile(app, { base, spaceId: prior.space, path: prior.path, title: prior.title, text: prior.text });
    else if (current) await deleteSource(app, current.id);
    return;
  }
  const paths: string[] = [];
  for (const [p, { before }] of Object.entries(files)) {
    const path = libraryPath(app, p);
    if (before.text === null) rmSync(path, { force: true });
    else {
      mkdirSync(dirname(path), { recursive: true });
      const fromGit = before.revision && /^[a-f0-9]{40,64}$/.test(before.revision) && git(app.libraryDir, ["show", `${before.revision}:${p}`]);
      if (!fromGit || !fromGit.ok || Buffer.from(fromGit.stdout).toString("base64") !== before.text || !git(app.libraryDir, ["restore", `--source=${before.revision}`, "--worktree", "--", p]).ok)
        writeFileSync(path, Buffer.from(before.text, "base64"));
    }
    paths.push(p);
  }
  if (target.kind === "skill") forgetSkillCache();
  commitLibrary(app.libraryDir, `user: undo agent change to ${target.kind} ${target.id}`, paths);
  if (target.kind === "skill" && paths.includes(`_skills/${target.id}/${BROWSER_STEPS_FILE}`)) {
    const prefix = `_skills/${target.id}/`;
    const hasSteps = existsSync(libraryPath(app, prefix + "SKILL.md")) && existsSync(libraryPath(app, prefix + BROWSER_STEPS_FILE));
    let data: BrowserSteps | undefined;
    if (hasSteps) {
      try { data = validateBrowserSteps(readSkillFile(app, target.id, BROWSER_STEPS_FILE)); }
      catch (error) {
        // Adopted skills may have had an ordinary attachment at this path before replay existed.
        if (!(error instanceof HttpError) || error.status !== 400) throw error;
      }
    }
    await reconcileSkillBrowserRules(app, target.id, data);
  }
  if (target.kind === "skill-groups") (await import("../../context/skills/agent-skills.ts")).refreshAgentEntries(app);
}

registerAskHandler(BEHAVIOR_CHANGE, async (app, ask, ctx) => {
  const change = ctx.change as Change;
  // Notices sent before 撤回 was the only action also had 保留.
  let result = "已保留这次改动。";
  if (ask.choice !== null && ask.options[ask.choice]?.label === UNDO) {
    await verifyCurrent(app, change);
    await restore(app, change);
    result = "本人撤回了这次改动。";
    await run(app.db, "update asks set context=json_set(context,'$.undone','owner') where id=?", ask.id);
    const refs = (ctx.proposals as ReviewRef[] | undefined) ?? [];
    if (refs.length) await (await import("./proposals/learning.ts")).reviewChangeUndone(app, refs, change.target.id);
    // The assistant's own idea for a skill, taken back: it does not make the same one again by itself (tools.ts save_skill, proposals.ts applyReviewSkill).
    // Remembered by name for a skill it made, by text for a text it changed; a change of other files only is not remembered.
    const version = change.target.kind === "skill" && !change.explicit ? (created(change) ? null : skillVersion(change)) : undefined;
    if (version !== undefined && (version || created(change))) await recordChoice(app, { userId: OWNER, kind: "skill", target: change.target.id, version, choice: "drop", via: "undo" });
    const seen = new Set<string>();
    for (const id of change.runIds) {
      const conv = await conversationOfRun(app, id);
      if (!conv || seen.has(conv) || !await findThread(app, conv)) continue;
      seen.add(conv);
      await addMessage(app, conv, "assistant", `${result} ${label[change.target.kind]}「${change.target.id}」已恢复到改动前。`, null, { record: true, behaviorReverted: id });
    }
  }
  await run(app.db, "update asks set result=? where id=?", result, ask.id);
  await run(app.db, "update notifications set read_at=coalesce(read_at, ?), context=json_remove(context,'$.held') where json_extract(context,'$.askId')=?", now(), ask.id);
}, async (app, ask, ctx, by, answer) => {
  if (by !== OWNER || ask.userId !== OWNER) throw new HttpError(403, "只有本人可以撤回");
  const picked = answer.choice === null || answer.choice === undefined ? undefined : ask.options[answer.choice];
  if (!picked) throw new HttpError(400, "这条通知只有“撤回”可以点");
  if (picked.label === UNDO) await verifyCurrent(app, ctx.change as Change);
});
