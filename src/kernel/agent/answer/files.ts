// 回答方式的两种文件：给谁看（audiences）、消息模板（templates）。docs/v2/kernel/answer-style.md 第 1 节。
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { commitLibrary, fileHistory } from "../../../core/git.ts";
import { HttpError } from "../../../core/util.ts";

export const answerKinds = ["audiences", "templates"] as const;
export type AnswerKind = (typeof answerKinds)[number];
const LABEL: Record<AnswerKind, string> = { audiences: "给谁看", templates: "消息模板" };

/** 什么都没选时用的：对话的“问答”，和主人之外的人默认按的“产品运营”。 */
export const DEFAULT_TEMPLATE = "answer";
export const DEFAULT_AUDIENCE = "product-ops";
/** 实例的主人没有另选时按这一种。 */
export const OWNER_AUDIENCE = "dev";

const line = (max: number) => z.string().trim().min(1).max(max);
const lines = (count: number, max: number) => z.array(line(max)).max(count).default([]);
const words = z.number().int().min(10).max(5000).optional();
/**
 * 发出前要答的一个问题。只写一句话的，写的人自己对一遍；写清做到和没做到各是什么样的，输出检查还会交给决策模型判：
 * 只给一句是非题时它答得不准（docs/v2/kernel/output-check.md 第 4 节）。
 */
export type Question = {
  ask: string; yes?: string; no?: string;
  /** 这一段用不上这个问题时是什么样；文档一段一段写，图注和指标不该拿“问题写清楚了吗”去问。 */
  na?: string;
  /** 要对照对方要的才能判，比如长短合不合适；别的问题不带，带上反而判不准。 */
  request?: boolean;
};
const question: z.ZodType<Question> = z.union([
  line(120).transform(ask => ({ ask })),
  z.strictObject({ ask: line(120), yes: line(120), no: line(120), na: line(120).optional(), request: z.boolean().optional() }),
  z.strictObject({ ask: line(120) }),
]);
const questions = z.array(question).max(8).default([]);
export const checkModes = ["off", "note", "revise"] as const;
/** 没过时怎么办：不查 / 照常写出去，记下来 / 退回改一次。 */
export type CheckMode = (typeof checkModes)[number];
const metaSchemas = {
  audiences: z.strictObject({
    name: line(20), description: line(200).optional(),
    /** 共享画像里的角色带这些词就算这一种。 */
    roles: lines(30, 20),
    /** 越小越不懂技术：群里有几种人时，开头按最小的写。 */
    plain: z.number().int().min(0).max(9),
    /** 写给这种人的内容都要答的问题。 */
    checks: questions,
  }),
  templates: z.strictObject({
    name: line(20), description: line(200).optional(),
    /** 管回答和消息，还是管文档。 */
    for: z.enum(["message", "document"]).default("message"),
    /** 第一句写什么。 */
    first: line(200),
    /** 哪些内容折叠。 */
    fold: lines(12, 60),
    /** 第一句和整条一般写多少字：只提醒写的人，写长了不算没过。 */
    limits: z.strictObject({ first: words, body: words }).default({}),
    /** 发出前要答的问题。 */
    checks: questions,
    check: z.enum(checkModes).default("off"),
  }),
};
/** builtin：随版本的原文；edited：知识库里的同名文件盖过了内置的；own：只在知识库里。 */
type Stored = { id: string; body: string; origin: "builtin" | "edited" | "own" };
export type Audience = z.infer<typeof metaSchemas.audiences> & Stored;
export type Template = z.infer<typeof metaSchemas.templates> & Stored;
type Files = { audiences: Audience; templates: Template };

const builtinDir = (kind: AnswerKind) => fileURLToPath(new URL(`./builtin/${kind}`, import.meta.url));
const libraryDir = (app: App, kind: AnswerKind) => join(app.libraryDir, "_answers", kind);
const idsIn = (dir: string) => existsSync(dir) ? readdirSync(dir).filter(f => f.endsWith(".md")).map(f => f.slice(0, -3)).sort() : [];

function checkId(id: string) {
  if (!/^[a-z0-9][a-z0-9-]{0,47}$/.test(id)) throw new HttpError(400, `名称不合法：${id}（小写字母、数字、连字符）`);
  return id;
}

function check<K extends AnswerKind>(kind: K, meta: unknown, body: string) {
  const parsed = metaSchemas[kind].safeParse(meta);
  if (!parsed.success) throw new HttpError(400, `${LABEL[kind]}格式不对：${parsed.error.issues.map(i => `${i.path.join(".") || i.code} ${i.message}`).join("；")}`);
  if (!body.trim()) throw new HttpError(400, `${LABEL[kind]}要写正文`);
  if (body.length > 6000) throw new HttpError(400, `${LABEL[kind]}的正文最多 6000 字：每一轮都会带上它`);
  return parsed.data as z.infer<(typeof metaSchemas)[K]>;
}
/** 编辑页交来的一份，格式不对就抛错；保存和“试一试”用同一份校验。 */
function checkInput<K extends AnswerKind>(kind: K, { body: text, ...meta }: Record<string, unknown>) {
  const body = typeof text === "string" ? text.trim() : "";
  return { meta: check(kind, meta, body), body };
}
/** 还没存的一份。 */
export function draftAnswer<K extends AnswerKind>(kind: K, input: Record<string, unknown>): Files[K] {
  const { meta, body } = checkInput(kind, input);
  return { ...meta, id: "draft", body, origin: "own" } as unknown as Files[K];
}

function parse<K extends AnswerKind>(kind: K, id: string, raw: string, origin: Stored["origin"]): Files[K] {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(raw);
  const body = raw.slice(m?.[0].length ?? 0).trim();
  return { ...check(kind, m ? YAML.parse(m[1]) : {}, body), id, body, origin } as unknown as Files[K];
}

/** 一份文件：知识库里的盖过内置的；都没有就是 null。 */
export function findAnswer<K extends AnswerKind>(app: App, kind: K, id: string): Files[K] | null {
  if (!/^[a-z0-9-]+$/.test(id)) return null;
  const builtin = join(builtinDir(kind), `${id}.md`), own = join(libraryDir(app, kind), `${id}.md`);
  const shipped = existsSync(builtin);
  if (existsSync(own)) {
    try { return parse(kind, id, readFileSync(own, "utf8"), shipped ? "edited" : "own"); }
    // 手改坏的文件和档案一样跳过：有内置的先用内置的。
    catch (e) { console.warn(`[omem] 跳过无法解析的${LABEL[kind]} ${id}：${(e as Error).message}`); }
  }
  return shipped ? parse(kind, id, readFileSync(builtin, "utf8"), "builtin") : null;
}

/** 全部文件，内置的在前。 */
export function listAnswers<K extends AnswerKind>(app: App, kind: K): Files[K][] {
  return [...new Set([...idsIn(builtinDir(kind)), ...idsIn(libraryDir(app, kind))])].flatMap(id => findAnswer(app, kind, id) ?? []);
}

export function readAnswer<K extends AnswerKind>(app: App, kind: K, id: string): Files[K] {
  const file = findAnswer(app, kind, checkId(id));
  if (!file) throw new HttpError(404, `没有这一种${LABEL[kind]}：${id}`);
  return file;
}

/**
 * 规则、档案、关注保存时用：新选的那一份要存在，`template` 只收管消息的，`docTemplate` 只收管文档的。
 * 没选、或者和保存前一样时不检查：后来被删掉的不该拦住别的改动。
 */
export function requireTemplate(app: App, id: string | null | undefined, field: "template" | "docTemplate", before?: string) {
  if (!id || id === before) return;
  const kind = field === "template" ? "message" : "document", label = kind === "message" ? "消息模板" : "文档模板";
  if (findAnswer(app, "templates", id)?.for === kind) return;
  const usable = listAnswers(app, "templates").filter(t => t.for === kind).map(t => `${t.id}（${t.name}）`).join("、");
  throw new HttpError(400, `没有这份${label}：${id}；${usable ? `可选 ${usable}` : `还没有${label}，先在“回答方式”里新建一份`}`);
}
export function requireAudience(app: App, id: string | null | undefined) {
  if (id && !findAnswer(app, "audiences", id)) throw new HttpError(400, `没有这一种“给谁看”：${id}；可选 ${listAnswers(app, "audiences").map(a => `${a.id}（${a.name}）`).join("、")}`);
}

/** 存进知识库：同名的盖过内置，进 Git。 */
export function saveAnswer(app: App, kind: AnswerKind, id: string, input: Record<string, unknown>) {
  checkId(id);
  const { meta, body } = checkInput(kind, input);
  const existed = existsSync(join(libraryDir(app, kind), `${id}.md`));
  mkdirSync(libraryDir(app, kind), { recursive: true });
  const file = { ...meta, checks: meta.checks.map(c => c.yes ? c : c.ask) };
  writeFileSync(join(libraryDir(app, kind), `${id}.md`), `---\n${YAML.stringify(file).trim()}\n---\n\n${body}\n`);
  commitLibrary(app.libraryDir, `user: ${existed ? "update" : "create"} answer ${kind}/${id}`);
  return readAnswer(app, kind, id);
}

const libraryFile = (app: App, kind: AnswerKind, id: string) => join(libraryDir(app, kind), `${id}.md`);
/** 知识库里那份的原文；没有时是 null。场景包导出和卸载用。 */
export function libraryAnswer(app: App, kind: AnswerKind, id: string) {
  const file = libraryFile(app, kind, checkId(id));
  return existsSync(file) ? readFileSync(file, "utf8") : null;
}
export const isBuiltinAnswer = (kind: AnswerKind, id: string) => existsSync(join(builtinDir(kind), `${id}.md`));
/** 名称和格式不对时抛错，说明哪里不对。 */
export function checkAnswerFile(kind: AnswerKind, id: string, raw: string) { parse(kind, checkId(id), raw, "own"); }

/** 场景包带来的一份原样写进知识库；知识库里已有同名文件时不动，返回 false。 */
export function addAnswer(app: App, kind: AnswerKind, id: string, raw: string, by: string) {
  checkAnswerFile(kind, id, raw);
  if (existsSync(libraryFile(app, kind, id))) return false;
  mkdirSync(libraryDir(app, kind), { recursive: true });
  writeFileSync(libraryFile(app, kind, id), raw);
  commitLibrary(app.libraryDir, `${by}: create answer ${kind}/${id}`);
  return true;
}

/** 删掉知识库里的那份：内置的回到原文，自己新增的就没有了。 */
export function deleteAnswer(app: App, kind: AnswerKind, id: string) {
  const file = join(libraryDir(app, kind), `${checkId(id)}.md`);
  if (!existsSync(file)) throw new HttpError(404, existsSync(join(builtinDir(kind), `${id}.md`)) ? `${LABEL[kind]} ${id} 没有改过，用的就是内置的` : `没有这一种${LABEL[kind]}：${id}`);
  rmSync(file);
  commitLibrary(app.libraryDir, `user: delete answer ${kind}/${id}`);
  return { restored: findAnswer(app, kind, id) };
}

export function answerHistory(app: App, kind: AnswerKind, id: string) {
  return fileHistory(app.libraryDir, `_answers/${kind}/${checkId(id)}.md`, 30);
}
