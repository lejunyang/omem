import type { App } from "../../../core/app.ts";
import { HttpError, json } from "../../../core/util.ts";
import { closedClassOf } from "../../../kernel/modules/context-classes.ts";
import { readableSourceIdsFor, spacesWithCapabilityFor } from "../../../kernel/identity/visibility/readers.ts";
import { sourceFlags, suppressed } from "../guard.ts";
import { notesOf, noteWarning, type SourceNote } from "../intake/attention.ts";
import { getSource, sourceText, type Source } from "../store.ts";
import { isDefinitionPath } from "../../metrics/definitions.ts";
import { workFileHeld, workRevision, type WorkMeta } from "../work.ts";
import type { Manifest, Original, ProductInput } from "./manifest.ts";

export type Audience = { app: App; readers: readonly string[]; spaces: string[] | null; evidenceSpaces?: readonly string[] | null };
export async function allowed(a: Audience, source: Source) {
  if (!a.readers.length || source.deletedAt || source.kind !== "work" || closedClassOf("sources", source) ||
      a.spaces && !a.spaces.includes(source.spaceId)) return false;
  const spaces = await spacesWithCapabilityFor(a.app, a.readers, "sources.view");
  return (!spaces || spaces.includes(source.spaceId)) &&
    (await readableSourceIdsFor(a.app, a.readers, [source.id], source.spaceId)).has(source.id);
}

export const expired = async (app: App, source: Pick<Source, "id" | "meta">) => {
  const meta = source.meta as WorkMeta;
  return !!meta.expiresAt && Date.parse(meta.expiresAt) <= Date.now() &&
    !(meta.process && !meta.keep && await workFileHeld(app, source.id, meta));
};

/** 凭名字、问法能指过去的：私密的、过期的、有疑点的都不算。标题和问法可能就出自有疑点的那几行，所以看整份。 */
export async function pointable(app: App, files: readonly { id: string; meta: string; visibility: string }[]): Promise<Set<string>> {
  const notes = await notesOf(app, files.map(f => f.id)), out = new Set<string>();
  for (const f of files)
    if (f.visibility !== "private" && !suppressed(f, notes.get(f.id))() && !await expired(app, { id: f.id, meta: json(f.meta, {}) })) out.add(f.id);
  return out;
}

/** The file can still be useful for a historical question. Recheck before using it as current evidence. */
export async function reuseNotice(app: App, source: Pick<Source, "id" | "meta"> & { kind: string },
  notes?: SourceNote[], from?: number, to?: number) {
  const warning = noteWarning(notes, from, to);
  const due = source.kind === "work" && await expired(app, source);
  return due ? warning ? "已到清理时间，" + warning : "已到清理时间" : warning;
}

export type LinkView = { state: "unavailable" } | (Original & { state: "current" | "expired" | "changed" | "review" });
/** A missing, deleted, private or out-of-scope dependency has the same external representation. */
export async function inspect(a: Audience, file: Original, kind: "definition" | "batch" | "previous"): Promise<LinkView> {
  const id = file.source.slice(4);
  let source: Source;
  try { source = await getSource(a.app, id); }
  catch (e) { if (e instanceof HttpError && e.status === 404) return { state: "unavailable" }; throw e; }
  if (source.id !== id || !await allowed(a, source)) return { state: "unavailable" };
  if (await expired(a.app, source)) return { ...file, state: "expired" };
  if (workRevision(source) !== file.revision) return { ...file, state: "changed" };
  if ((kind === "definition") !== isDefinitionPath(source.uri) || kind === "previous" && source.meta.process)
    return { state: "unavailable" };
  if ((await sourceFlags(a.app, source.id)).length ||
      noteWarning((await notesOf(a.app, [id])).get(id))) return { ...file, state: "review" };
  if (kind === "definition") {
    const { evidenceState } = await import("../../metrics/definition/review.ts");
    const spaces = a.evidenceSpaces === undefined ? a.spaces : a.evidenceSpaces;
    if ((await evidenceState(a.app, source, await sourceText(a.app, source.id), a.readers, spaces)).invalid.size)
      return { ...file, state: "review" };
  }
  return { ...file, state: "current" };
}

export async function verifyLinks(a: Audience, self: string | undefined, data: Manifest, input: ProductInput) {
  const verify = async (ref: Original, kind: "batch" | "previous" | "definition") => {
    if (ref.source === "src:" + self || (await inspect(a, ref, kind)).state !== "current")
      throw new HttpError(409, "工作文件或口径的引用无法复用，请核实本空间原件、权限和修订");
  };
  if (!a.readers.length) throw new HttpError(403, "缺少核对工作成果的用户");
  if (input.mode === "start" && data.previous) await verify(data.previous, "previous");
  for (const ref of data.definitions ?? []) await verify(ref, "definition");
  for (const part of input.batches) if (part.state === "done" && part.file) await verify(part.file, "batch");
}
