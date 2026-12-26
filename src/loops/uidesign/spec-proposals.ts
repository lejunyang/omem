import { seqFlatMap } from "../../core/seq.ts";
import YAML from "yaml";
import { z } from "zod";
import type { App } from "../../core/app.ts";
import { all, one, run } from "../../core/db.ts";
import { HttpError, newId, now, sha256 } from "../../core/util.ts";
import { accessibleSpaces } from "../../core/users.ts";
import { can } from "../../kernel/identity/permissions.ts";
import {
  checkSpecName, componentSchema, exceptionSchema, overrideSchema, patternSchema, patternText, readRawSpec, readSpec, readSpecFile, ruleSchema,
  scopeText, SPEC_FILES, spaceSpecs, specChain, specExists, specNameFor, visibleSpecs, writeSpecFile, type Overlay, type RawSpec, type SpecWhere,
} from "./spec.ts";
import type { ComponentEntry } from "./types.ts";

/**
 * Proposed changes to a design spec (docs/v2/loops/ui-design.md §4 “怎么改”). An agent never edits a spec:
 * it proposes one change (a component, a custom block, an allowed override, an exception, a page
 * pattern, a rule, a token) with its reason and the materials it rests on; a person with
 * `uidesign.spec.edit` accepts it (written into the file, the library committed) or rejects it.
 *
 * A proposal remembers what the item it changes looked like (`guard`): accepting it after that item
 * changed is refused with 409, so a stale proposal never overwrites a newer edit.
 */

const basis = {
  reason: z.string().trim().min(1).max(1000).describe("为什么要改"),
  evidence: z.array(z.string().trim().min(1).max(300)).max(20).optional().describe("依据：材料引用，如 src:<材料id>#L3-L9、mem:<id>、消息链接"),
};
export const specChangeSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("token"), ...basis,
    path: z.string().trim().min(1).max(200).describe("modes、space、radius、font.size、font.weight 整组替换；color.<名>、shadow.<名>、font.lineHeight.<名> 改一项"),
    value: z.unknown().describe("新值；null 表示删掉这一项"),
  }),
  z.strictObject({ kind: z.literal("component"), ...basis, value: componentSchema.describe("组件库组件的整条对照（同名的替换）") }),
  z.strictObject({ kind: z.literal("custom-block"), ...basis, value: componentSchema.describe("项目自有的块（kind 记成 custom，同名的替换）") }),
  z.strictObject({ kind: z.literal("override"), ...basis, component: z.string().trim().min(1), value: overrideSchema.describe("允许的样式覆盖，追加到这个组件的 overrides") }),
  z.strictObject({ kind: z.literal("exception"), ...basis, value: exceptionSchema.describe("追加一条例外") }),
  z.strictObject({ kind: z.literal("pattern"), ...basis, value: patternSchema.describe("整篇页面模式（同 id 的替换），body 是正文") }),
  z.strictObject({ kind: z.literal("rule"), ...basis, value: ruleSchema.describe("一条规则（同 id 的替换）") }),
]);
export type SpecChange = z.infer<typeof specChangeSchema>;
export const specProposalInput = z.strictObject({
  space: z.string().max(100).optional().describe("哪个空间的规范，默认当前空间"),
  spec: z.string().max(64).optional().describe("改哪一份：这个空间能用的任意一份（按目录或页面用的也算）或它们继承链上的；不给时例外按它的 file / page 选，其余用默认那份"),
  change: specChangeSchema,
});

// ---- applying a change to a file ------------------------------------------

const TOKEN_WHOLE = new Set(["modes", "space", "radius", "font.size", "font.weight"]);
const TOKEN_KEYED = ["color", "shadow", "font.lineHeight"];

/** A token path as the object path in tokens.json: a scale as a whole, or one named color / shadow / line height (the name may hold dots). */
function tokenPath(path: string): string[] {
  if (TOKEN_WHOLE.has(path)) return path.split(".");
  for (const root of TOKEN_KEYED) if (path.startsWith(`${root}.`) && path.length > root.length + 1) return [...root.split("."), path.slice(root.length + 1)];
  throw new HttpError(400, `token 路径不认识：${path}（modes、space、radius、font.size、font.weight，或 color.<名>、shadow.<名>、font.lineHeight.<名>）`);
}
function getIn(obj: unknown, path: string[]): unknown {
  return path.reduce<unknown>((o, k) => (o && typeof o === "object" ? (o as Record<string, unknown>)[k] : undefined), obj);
}

function yamlDoc(text: string | null, empty: unknown[] | Record<string, unknown>) {
  const doc = YAML.parseDocument(text ?? "");
  if (doc.errors.length) throw new HttpError(409, `文件现在读不了，先修好再接受：${doc.errors[0].message.split("\n")[0]}`);
  if (doc.contents === null) (doc as YAML.Document).contents = doc.createNode(empty);
  return doc;
}
function appendIn(doc: YAML.Document, path: (string | number)[], value: unknown) {
  if (doc.hasIn(path)) doc.addIn(path, value);
  else doc.setIn(path, doc.createNode([value]));
}

type Next = { file: string; target: string; guard: string; content: string };
const hash = (v: unknown) => sha256(JSON.stringify(v ?? null));
const strip = <T extends object>(v: T) => JSON.parse(JSON.stringify(v)) as T;

/** What the spec's file would hold with the change made, and the item it touches as it is now. */
export function nextFile(app: App, spec: string, change: SpecChange): Next {
  const raw: RawSpec | null = specExists(app, spec) ? readRawSpec(app, spec) : null;
  const read = (rel: string) => (raw ? readSpecFile(app, spec, rel) : null);
  switch (change.kind) {
    case "token": {
      const path = tokenPath(change.path);
      const text = read(SPEC_FILES.tokens);
      let data: Record<string, unknown>;
      try { data = text ? JSON.parse(text) : { version: 1 }; }
      catch { throw new HttpError(409, "tokens.json 现在读不了，先修好再接受"); }
      const prev = getIn(data, path);
      let at: Record<string, unknown> = data;
      for (const k of path.slice(0, -1)) at = (at[k] && typeof at[k] === "object" ? at[k] : (at[k] = {})) as Record<string, unknown>;
      const last = path[path.length - 1];
      if (change.value === null) delete at[last];
      else at[last] = change.value;
      return { file: SPEC_FILES.tokens, target: change.path, guard: hash(prev), content: JSON.stringify(data, null, 2) };
    }
    case "component":
    case "custom-block": {
      const value: ComponentEntry = strip({ ...change.value, ...(change.kind === "custom-block" ? { kind: "custom" as const } : {}) });
      const doc = yamlDoc(read(SPEC_FILES.components), []);
      const list = (doc.toJS() ?? []) as { name?: string }[];
      const i = list.findIndex((c) => c?.name === value.name);
      if (i >= 0) doc.setIn([i], doc.createNode(value));
      else doc.add(doc.createNode(value));
      return { file: SPEC_FILES.components, target: value.name, guard: hash(raw?.components.find((c) => c.name === value.name)), content: doc.toString() };
    }
    case "override": {
      const doc = yamlDoc(read(SPEC_FILES.components), []);
      const list = (doc.toJS() ?? []) as { name?: string }[];
      const i = list.findIndex((c) => c?.name === change.component);
      const value = strip(change.value);
      if (i >= 0) appendIn(doc, [i, "overrides"], value);
      else {
        // Overriding a component the spec inherits: an entry of that name carries only the override (overrides append on merge).
        const merged = raw ? readSpec(app, spec) : null;
        if (!merged?.components.some((c) => c.name === change.component)) throw new HttpError(400, `规范 ${spec} 里没有组件 ${change.component}`);
        doc.add(doc.createNode({ name: change.component, overrides: [value] }));
      }
      return { file: SPEC_FILES.components, target: `${change.component}.overrides`, guard: hash(null), content: doc.toString() };
    }
    case "exception": {
      const doc = yamlDoc(read(SPEC_FILES.rules), {});
      appendIn(doc, ["exceptions"], strip(change.value));
      return { file: SPEC_FILES.rules, target: `exceptions.${change.value.rule}`, guard: hash(null), content: doc.toString() };
    }
    case "rule": {
      const doc = yamlDoc(read(SPEC_FILES.rules), {});
      const rules = ((doc.toJS() as { rules?: { id?: string }[] } | null)?.rules ?? []);
      const i = rules.findIndex((r) => r?.id === change.value.id);
      const value = strip(change.value);
      if (i >= 0) doc.setIn(["rules", i], doc.createNode(value));
      else appendIn(doc, ["rules"], value);
      return { file: SPEC_FILES.rules, target: `rules.${change.value.id}`, guard: hash(raw?.rules.rules?.find((r) => r.id === change.value.id)), content: doc.toString() };
    }
    case "pattern": {
      const value = strip(change.value);
      return { file: `patterns/${value.id}.md`, target: `pattern.${value.id}`, guard: hash(raw?.patterns.find((p) => p.id === value.id)), content: patternText(value) };
    }
  }
}

// ---- proposals --------------------------------------------------------------

export type SpecProposal = {
  id: string; spec: string; space: string; file: string; kind: SpecChange["kind"]; target: string;
  change: SpecChange; reason: string; evidence: string[];
  status: "pending" | "accepted" | "rejected"; createdBy: string; runId: string | null; conversationId: string | null; createdAt: string;
  decidedBy: string | null; decidedAt: string | null; note: string | null; commit: string | null;
};
type Row = {
  id: string; spec: string; space_id: string; file: string; kind: string; target: string; change: string; reason: string; evidence: string; guard: string;
  status: string; created_by: string; run_id: string | null; conversation_id: string | null; created_at: string;
  decided_by: string | null; decided_at: string | null; decision_note: string | null; commit_hash: string | null;
};
const toProposal = (r: Row): SpecProposal => ({
  id: r.id, spec: r.spec, space: r.space_id, file: r.file, kind: r.kind as SpecChange["kind"], target: r.target,
  change: JSON.parse(r.change), reason: r.reason, evidence: JSON.parse(r.evidence),
  status: r.status as SpecProposal["status"], createdBy: r.created_by, runId: r.run_id, conversationId: r.conversation_id, createdAt: r.created_at,
  decidedBy: r.decided_by, decidedAt: r.decided_at, note: r.decision_note, commit: r.commit_hash,
});
export { type Row as SpecProposalRow, toProposal as specProposalFromRow };

/**
 * Which spec a proposal from this space is for: any one the space can use (`uidesign.spec`,
 * `uidesign.specs`) or one up their `extends` chains. Not given: the one for `where` (an exception's
 * file or page), else the default one; a space with only scoped specs and no place says to choose.
 */
export async function proposalSpec(app: App, spaceId: string, requested?: string, where?: SpecWhere) {
  const usable = await spaceSpecs(app, spaceId);
  if (!usable.length) throw new HttpError(400, "这个空间还没有设计规范：请本人先在空间设置里指定 uidesign.spec");
  if (requested) {
    if (usable.some((s) => s.name === requested)) return checkSpecName(requested);
    if (!usable.some((s) => specChain(app, s.name).includes(requested)))
      throw new HttpError(400, `规范 ${requested} 不是这个空间能用的规范，也不在它们的继承链上；能用的：${usable.map((s) => `${s.name}（${scopeText(s)}）`).join("、")}`);
    return requested;
  }
  const which = (where ? await specNameFor(app, spaceId, where) : null) ?? await specNameFor(app, spaceId);
  if (which) return checkSpecName(which.name);
  const names = [...new Set(usable.map((s) => s.name))];
  if (names.length === 1) return checkSpecName(names[0]);
  throw new HttpError(400, `这个空间按目录或页面用几份规范、没有默认的那份：用 spec 指定改哪一份（${usable.map((s) => `${s.name}（${scopeText(s)}）`).join("、")}）`);
}

/** Record a proposal. The change must leave the spec readable now; it is not written. */
export async function proposeSpecChange(app: App, input: { space: string; spec?: string; change: SpecChange }, by: { userId: string; runId: string | null; conversationId: string | null }) {
  const change = specChangeSchema.parse(input.change);
  // An exception names its file or page: the spec that covers that place.
  const where: SpecWhere | undefined = change.kind === "exception" ? (change.value.file ? { file: change.value.file } : change.value.page ? { page: change.value.page } : undefined) : undefined;
  const spec = await proposalSpec(app, input.space, input.spec, where);
  const next = nextFile(app, spec, change);
  readSpec(app, spec, new Map([[`${spec}/${next.file}`, next.content]]) as Overlay);
  const id = newId("usp");
  await run(app.db, `insert into uidesign_spec_proposals(id,spec,space_id,file,kind,target,change,reason,evidence,guard,status,created_by,run_id,conversation_id,created_at)
    values(?,?,?,?,?,?,?,?,?,?,'pending',?,?,?,?)`, id, spec, input.space, next.file, change.kind, next.target, JSON.stringify(change),
  change.reason, JSON.stringify(change.evidence ?? []), next.guard, by.userId, by.runId, by.conversationId, now());
  await app.emit({ type: "changed", entity: "uidesign-spec-proposal", id, spaceId: input.space });
  return { id, spec, file: next.file, target: next.target, status: "pending" as const };
}

/** Proposals by spec and status, newest first, in the spaces given (null: all). */
export async function listSpecProposals(app: App, opts: { spec?: string; status?: string; spaces: string[] | null; limit?: number }): Promise<SpecProposal[]> {
  const status = opts.status ?? "pending";
  const spec = opts.spec ?? "";
  const limit = Math.min(opts.limit ?? 100, 200);
  const rows = opts.spaces
    ? await seqFlatMap(opts.spaces, (space) => all<Row>(app.db, `select * from uidesign_spec_proposals where space_id = ? and status = ? and (spec = ? or ? = '')
        order by created_at desc, id desc limit ?`, space, status, spec, spec, limit))
    : await all<Row>(app.db, `select * from uidesign_spec_proposals where status = ? and (spec = ? or ? = '')
        order by created_at desc, id desc limit ?`, status, spec, spec, limit);
  const newest = (a: Row, b: Row) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id);
  return rows.sort(newest).slice(0, limit).map(toProposal);
}

export async function getSpecProposal(app: App, id: string): Promise<SpecProposal> {
  const r = await one<Row>(app.db, "select * from uidesign_spec_proposals where id = ?", id);
  if (!r) throw new HttpError(404, "提议不存在");
  return toProposal(r);
}

/** Visibility of both the spec and the source space, as in the dedicated HTTP routes. */
export async function authorizeSpecProposal(app: App, p: Pick<SpecProposal, "spec" | "space">, user: string, edit = false) {
  const readable = await accessibleSpaces(app, user), specs = await visibleSpecs(app, user);
  if (readable && !readable.includes(p.space) || specs && !specs.has(p.spec)) throw new HttpError(404, "提议不存在");
  if (edit && !await can(app, user, "uidesign.spec.edit")) throw new HttpError(403, "你不能决定设计规范提议");
}

/** Accept (write the file, commit) or reject. Accepting after the item changed since the proposal: 409. */
export async function decideSpecProposal(app: App, id: string, user: string, accept: boolean, note?: string) {
  const p = await getSpecProposal(app, id);
  await authorizeSpecProposal(app, p, user, true);
  if (p.status !== "pending") throw new HttpError(409, "提议已处理");
  let commit: string | null = null;
  if (accept) {
    const next = nextFile(app, p.spec, p.change);
    const row = (await one<{ guard: string }>(app.db, "select guard from uidesign_spec_proposals where id = ?", id))!;
    if (next.guard !== row.guard) throw new HttpError(409, `规范 ${p.spec} 里的 ${p.target} 在提议之后被改过：拒绝这条，按现在的内容重新提议`);
    commit = (await writeSpecFile(app, p.spec, next.file, next.content, user, `${user}: accept ui design spec proposal ${id} (${p.kind} ${p.target})`)).commit;
  }
  const status = accept ? "accepted" : "rejected";
  await run(app.db, "update uidesign_spec_proposals set status = ?, decided_by = ?, decided_at = ?, decision_note = ?, commit_hash = ? where id = ? and status = 'pending'",
    status, user, now(), note?.trim() || null, commit, id);
  await app.emit({ type: "changed", entity: "uidesign-spec-proposal", id, spaceId: p.space });
  return { ...await getSpecProposal(app, id) };
}
