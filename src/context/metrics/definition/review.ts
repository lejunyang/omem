import type { App } from "../../../core/app.ts";
import { spaceHome } from "../../../kernel/identity/context-ownership.ts";
import { seqEvery } from "../../../core/seq.ts";
import { HttpError, sha256 } from "../../../core/util.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { keptHere, sourceVisible, sourceVisibleViaEntry } from "../../../kernel/identity/visibility.ts";
import { closedClassOf } from "../../../kernel/modules/context-classes.ts";
import { sourceRange } from "../../shared/addresses/address.ts";
import { flagsFromMeta } from "../../sources/guard.ts";
import { notesOf, notesOn } from "../../sources/intake/attention.ts";
import { entryResolver } from "../../sources/shared/access.ts";
import { getSource, sourceText, type Source } from "../../sources/store.ts";
import { directLines } from "../../sources/intake/direct-lines.ts";
import { definitionAudience, relatedEvidence } from "./scope.ts";
import { entryLines } from "./markdown.ts";
import { citations, coverage, layoutDelta, type Citation } from "./quality.ts";

type Stamp = { ref: string; hash: string };
export type CheckedDefinition = ReturnType<typeof layoutDelta> & { base: string | null; proofs: Stamp[] };
type Check = { space: string; self?: string; readers: readonly string[]; spaces?: readonly string[] | null };
const refOf = (c: Citation) => sha256(JSON.stringify([c.id, c.from, c.to, c.malformed]));

/** A share stays a reference to the entry. Hash only the cited lines, not unrelated additions to the material. */
function inspector(app: App, scope: Check, writing: boolean) {
  const related = relatedEvidence(app, scope.space, scope.readers, scope.spaces, writing);
  let audience: readonly string[] | undefined;
  const sources = new Map<string, { id: string; lines: string[]; unavailable: (c: Citation) => boolean } | null>();
  const resolve = entryResolver(app);
  async function open(id: string) {
    const entry = await resolve(id);
    let source: Source;
    try { source = await getSource(app, entry?.originalId ?? id); }
    catch (e) { if (e instanceof HttpError && e.status === 404) return null; throw e; }
    const space = entry?.entrySpaceId ?? source.spaceId;
    if (source.id === scope.self || source.deletedAt || closedClassOf("sources", source)) return null;
    const expanded = !!source.meta.perReader && (await spaceHome(app, space))?.level !== "personal";
    if (expanded && (entry || !scope.readers.length || source.visibility !== "space" || await keptHere(app, source.id))) return null;
    if (space !== scope.space) {
      if (entry || !await related(source.id, space)) return null;
    } else if (!scope.readers.length) {
      // Host-side copies have no implicit reader. A restricted original requires an explicit reader.
      if (entry || await keptHere(app, source.id)) return null;
    } else {
      if (expanded && writing) audience ??= await definitionAudience(app, scope.space, scope.readers);
      const readers = expanded && audience ? audience : scope.readers;
      if (!await seqEvery(readers, async reader => !!reader && await can(app, reader, "sources.view", space) &&
        (entry ? await sourceVisibleViaEntry(app, reader, source.id, space) : await sourceVisible(app, reader, source.id)) === true)) return null;
    }
    const text = await sourceText(app, source.id);
    const direct = expanded && await directLines(app, source, text);
    if (expanded && !direct) return null;
    const marks = flagsFromMeta(JSON.stringify(source.meta));
    const notes = (await notesOf(app, [source.id])).get(source.id);
    const unavailable = (c: Citation) => !!direct && !direct(c.from, c.to) ||
      marks.some(f => f.lineEnd >= (c.from ?? 1) && f.lineStart <= (c.to ?? Infinity)) ||
      notesOn(notes, c.from, c.to).some(n => ["wrong", "outdated", "exclude"].includes(n.kind));
    return { id: source.id, lines: text.split("\n"), unavailable };
  }
  return async (c: Citation) => {
    if (c.malformed) return null;
    if (!sources.has(c.id)) sources.set(c.id, await open(c.id));
    const s = sources.get(c.id);
    if (!s || c.to && c.to > s.lines.length) return null;
    const part = s.lines.slice((c.from ?? 1) - 1, c.to).join("\n");
    if (!part.trim() || s.unavailable(c)) return null;
    return sha256(JSON.stringify([s.id, part]));
  };
}

/** 提名也按实际写入规则检查有内嵌内容的文档，整篇引用不转给团队。 */
export async function usableDefinitionRange(app: App, scope: Check, ref: string) {
  const match = /^src:([\w-]+)#(L[\dL-]+)$/.exec(ref);
  const range = match && sourceRange(match[2]);
  if (!match || !range?.from) return false;
  return !!await inspector(app, scope, true)({ id: match[1], ...range, line: 1, malformed: false });
}

export async function prepareDefinition(app: App, input: Check & { path: string; base: string | null; before: string; text: string; prior?: CheckedDefinition }) {
  const { before, text, path } = input;
  const delta = layoutDelta(path, before, text);
  const oldLinks = citations(before);
  const old = new Set(oldLinks.map(refOf));
  const previousLines = before.split("\n"), lines = text.split("\n");
  const unchanged = new Set(oldLinks.map(c => previousLines[c.line - 1]));
  const previous = stamps(input.prior);
  const proofs = new Map<string, string>(), checked = new Set<string>();
  const inspect = inspector(app, input, true);
  for (const c of citations(text)) {
    const ref = refOf(c);
    if (checked.has(ref)) continue;
    // An editorial change never re-certifies a previous citation. Legacy entries remain readable and editable.
    if (old.has(ref) && (delta.discoveryOnly || unchanged.has(lines[c.line - 1]))) {
      const prior = previous.get(ref);
      if (prior) proofs.set(ref, prior);
      continue;
    }
    const hash = await inspect(c);
    if (!hash) {
      throw new HttpError(409, `第 ${c.line} 行的口径依据无法核实。请用本空间的原件、共享入口或关联团队空间中全体用户可读的原件，核对行号、权限和当前有效性`);
    }
    // 同一出处也可能用于新增的另一行。原行沿用的凭据不能代替新行的权限检查。
    checked.add(ref);
    proofs.set(ref, hash);
  }
  const receipt: CheckedDefinition = { ...delta, base: input.base, proofs: [...proofs].map(([ref, hash]) => ({ ref, hash })) };
  return { receipt, coverage: coverage(path, text) };
}

function stamps(record?: CheckedDefinition) {
  const proofs = Array.isArray(record?.proofs) ? record.proofs : [];
  return new Map(proofs.filter(p => p && typeof p.ref === "string" && typeof p.hash === "string").map(p => [p.ref, p.hash]));
}

/** Recheck what was observable when the file was written. Absent snapshots are not positive verification. */
export async function evidenceState(app: App, s: Source, text: string, readers: readonly string[], spaces?: readonly string[] | null) {
  const checked = s.meta.definition as CheckedDefinition | undefined;
  const hashes = stamps(checked);
  const inspect = inspector(app, { space: s.spaceId, self: s.id, readers, spaces }, false);
  const invalid = new Set<number>();
  let verified = 0;
  const entries = citations(text);
  for (const c of entries) {
    const prior = hashes.get(refOf(c));
    const current = await inspect(c);
    if (!current || prior && prior !== current) invalid.add(c.line);
    else if (prior) verified++;
  }
  const rows = new Set([...entryLines(text)].filter(r => !!r.cells && ["column", "usage"].includes(r.section)).map(r => r.index + 1));
  // 未识别小节的坏链接仍报告行号，但没有依据把那一句当作所有字段共同的前提。
  const global = entries.some(c => !c.prose && invalid.has(c.line) && !rows.has(c.line));
  const supported = new Set(entries.filter(c => !invalid.has(c.line) && rows.has(c.line)).map(c => c.line));
  const excluded = (n: number, field: string) => invalid.has(n) || invalid.size > 0 && (field === "confirmed" ||
    global && !["title", "table", "alias"].includes(field) && !supported.has(n));
  return { invalid, excluded, verified, total: entries.length, stamp: sha256(JSON.stringify([[...invalid], verified, entries.length])) };
}
