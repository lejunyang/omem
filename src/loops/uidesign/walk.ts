/**
 * “走查这一页” from the browser extension's side panel (docs/v2/loops/ui-design.md §8.6): a person opens a
 * page, clicks once, and sees where it does not follow the design spec.
 *
 * One route, two steps, both `POST /api/uidesign/walk`:
 *   1. without `probe`: which space the page belongs to and whether it has a spec — the extension
 *      needs the spec's component matchers before it reads the page (`collect`), and a prototype's
 *      preview page says whether it can be compared with its confirmed version;
 *   2. with `probe` (the extension's collect result, as JSON text): the snapshot is kept, the page
 *      rules are checked, and with `baseline` the page is compared too. Both are kept as checks on
 *      the page's path and scene, so what was ignored last time stays ignored.
 *
 * The space: the one given (it must be readable); a prototype's preview page (`/pv/<id>/…`) is its
 * repository's (or its business space's); any other page goes by the browser sites the spaces bind
 * (`resolveBrowserSite`). None, or several equally good: the person picks (`choose-space`).
 *
 * The probe comes from a page and from a browser: it is checked as untrusted input (its shape, at
 * most the channel's 3 MB, a bounded tree) before anything reads it.
 */
import { seqMap } from "../../core/seq.ts";
import type { App } from "../../core/app.ts";
import { findSpace, getSpace, listSpaces, type Space } from "../../core/spaces.ts";
import { accessibleSpaces } from "../../core/users.ts";
import { HttpError, truncate } from "../../core/util.ts";
import { resolveBrowserSite } from "../mocks/sites.ts";
import { checkProbe } from "./check/page-rules.ts";
import { carryStatus, checkFindings, recordCheck, type CheckSummary, type StoredFinding, type UiCheck } from "./checks.ts";
import { protoByPreview, previewOfUrl, sceneFromPath } from "./comments.ts";
import { compareAndRecord, resolveBaseline } from "./compare-check.ts";
import { compMatchers, type CollectOptions } from "./probe/collect.ts";
import { saveProbe } from "./probe/store.ts";
import { ProbeError, probeFromResult } from "./probe/server.ts";
import { readProto, type UiProto } from "./protos/index.ts";
import { repoProtoOf } from "./protos/repo-proto.ts";
import { hasSpaceSpec, loadSpecNamed, pickSpaceSpec, spaceSpecs, specNameFor, SpecError, type SpaceSpec } from "./spec.ts";
import { pageWhere } from "./spec-scope.ts";
import type { Probe, ProbeNode, Spec } from "./types.ts";

/** The collect result is at most this long as JSON text: the browser channel's budget for a probe. */
export const WALK_PROBE_CHARS = 3 * 1024 * 1024;
/** A tree past these is not a page snapshot the collector makes (5000 elements and 60 levels by default). */
const MAX_NODES = 20_000;
const MAX_DEPTH = 200;

export type WalkSpace = { id: string; name: string };
/** What a preview page of a prototype can be compared with: its confirmed version at this scene. */
export type WalkProto = {
  id: string; title: string; version: number; confirmedVersion: number | null; scene: string | null;
  /** `proto:<id>:<scene>` when there is a confirmed version with a snapshot of this scene; else null and `why`. */
  baseline: string | null;
  why?: string;
};
export type WalkFinding = {
  /** The finding's row id (what `POST /api/uidesign/findings/status` takes). */
  id: string;
  check: string;
  kind: "page" | "compare";
  rule: string; layer: StoredFinding["layer"]; level: StoredFinding["level"]; status: StoredFinding["status"];
  note?: string; expected?: string; actual?: string; fix?: string; delta?: number;
  /** The element: its selector in the page (` >>> ` between shadow roots and frames), tag and the start of its text. */
  sel?: string; tag?: string; text?: string; comp?: string;
  /** file:line, when the page carries source locations. */
  src?: string;
};
export type WalkCheck = { id: string; outcome: UiCheck["outcome"]; summary: CheckSummary };
/** A spec the space can use (its `uidesign.specs` in order, then the default): what the person may pick instead. */
export type WalkSpec = Omit<SpaceSpec, "from">;

export type WalkAnswer =
  | { state: "choose-space"; reason: "none" | "many"; spaces: WalkSpace[]; message: string }
  | { state: "no-spec"; space: WalkSpace; specs: WalkSpec[]; message: string }
  | { state: "bad-spec"; space: WalkSpace; spec: string; specs: WalkSpec[]; message: string }
  | { state: "ready"; space: WalkSpace; spec: string; specs: WalkSpec[]; scene: string | null; target: string; collect: CollectOptions; proto?: WalkProto }
  | {
    /** `spec`: the one used (asked for, or by the page's address and viewport); `specs`: the ones the space can use. */
    state: "done"; space: WalkSpace; spec: string; specs: WalkSpec[]; scene: string | null; target: string; url: string; nodes: number; probe: string;
    /** What the snapshot left out (a node or depth limit, a cross-origin frame). */
    note?: string;
    page: WalkCheck;
    compare?: WalkCheck & { baseline: string; label: string; notes: string[] };
    /** The comparison could not be made (the baseline did not read): why. The page check stands. */
    compareError?: string;
    findings: WalkFinding[];
    proto?: WalkProto;
  };

/** `spec`: check with this one of the space's specs; `width`: the viewport the extension reports (before the probe has one). */
export type WalkInput = { url: string; space?: string; baseline?: string; probe?: string; spec?: string; width?: number };

const spaceOf = (s: Pick<Space, "id" | "name">): WalkSpace => ({ id: s.id, name: s.name });

/** The page as an address without its hash: walks of the same path (and scene) are the same object. */
function pageUrl(raw: string): URL {
  const u = URL.parse(raw);
  if (!u || !["http:", "https:"].includes(u.protocol)) throw new HttpError(400, "只能走查 HTTP 或 HTTPS 的页面");
  return u;
}

/** What a walk is kept as: the page's address without query and hash, and the scene when there is one. */
export function walkTarget(url: string, scene: string | null): string {
  const u = pageUrl(url);
  return `${u.origin}${u.pathname}${scene ? `#scene=${scene}` : ""}`;
}

type Where = { space: Space; proto?: UiProto; scene: string | null } | { choose: "none" | "many"; spaces: WalkSpace[] };

/** The scene an address shows, by the repository's convention (`uidesign.repoProto.sceneParam`), else null. */
function sceneIn(repo: Space | null, path: string): string | null {
  const param = repo ? repoProtoOf(repo)?.sceneParam : undefined;
  return param ? sceneFromPath(path, param) : null;
}

/** Spaces the person reads that have a spec, for them to pick one when the page names none (at most 50 of the first 500 spaces). */
async function specSpaces(app: App, readable: string[] | null): Promise<WalkSpace[]> {
  const ids = (readable ?? (await listSpaces(app)).map((s) => s.id)).slice(0, 500);
  const out: WalkSpace[] = [];
  for (const id of ids) {
    if (out.length >= 50) break;
    const s = await findSpace(app, id);
    if (s && s.kind !== "worktree" && await hasSpaceSpec(app, id)) out.push(spaceOf(s));
  }
  return out;
}

/** Which space a page is walked in, as the person may read it. */
async function locate(app: App, userId: string, url: string, given: string | undefined): Promise<Where> {
  const readable = await accessibleSpaces(app, userId);
  const canRead = (id: string) => !readable || readable.includes(id);
  const u = pageUrl(url);
  const preview = previewOfUrl(u.pathname + u.search);
  const proto = preview ? await protoByPreview(app, preview.preview) : null;
  if (given) {
    if (!canRead(given)) throw new HttpError(403, "不能看这个空间");
    const space = await getSpace(app, given);
    const repo = proto ? await findSpace(app, proto.repoSpaceId) : space.kind === "repo" ? space : null;
    return { space, ...(proto && await canReadProto(app, userId, proto) ? { proto } : {}), scene: sceneIn(repo, preview ? preview.path : u.pathname + u.search) };
  }
  if (proto && preview) {
    // A prototype's preview: its repository (whose spec it is built to), else its business space.
    if (!await canReadProto(app, userId, proto)) throw new HttpError(404, "这个预览不是你能看的原型");
    const id = canRead(proto.repoSpaceId) ? proto.repoSpaceId : proto.spaceId;
    return { space: await getSpace(app, id), proto, scene: sceneIn(await findSpace(app, proto.repoSpaceId), preview.path) };
  }
  const matches = await resolveBrowserSite(app, userId, u.href);
  const places = [...new Map(matches.map((m) => [m.repo ?? m.space, m])).values()];
  if (places.length === 1) {
    const m = places[0];
    const repo = m.repo ? await findSpace(app, m.repo) : null;
    return { space: await getSpace(app, m.repo ?? m.space), scene: sceneIn(repo, u.pathname + u.search) };
  }
  if (places.length > 1) {
    const spaces = (await seqMap(places, (m) => findSpace(app, m.repo ?? m.space))).filter((s): s is Space => !!s).map(spaceOf);
    return { choose: "many", spaces };
  }
  return { choose: "none", spaces: await specSpaces(app, readable) };
}

async function canReadProto(app: App, userId: string, p: UiProto): Promise<boolean> {
  try {
    await readProto(app, userId, p.id);
    return true;
  } catch {
    return false;
  }
}

/** A preview page's prototype: whether its confirmed version has a snapshot of this scene to compare with. */
async function protoOffer(app: App, userId: string, p: UiProto, scene: string | null): Promise<WalkProto> {
  const full = await readProto(app, userId, p.id);
  const base = { id: p.id, title: p.title, version: p.version, confirmedVersion: p.confirmedVersion ?? null, scene };
  if (!p.confirmedVersion) return { ...base, baseline: null, why: "这个原型还没有确认过版本" };
  if (!scene) return { ...base, baseline: null, why: "从地址里认不出是哪个场景" };
  const v = full.versions.find((x) => x.seq === p.confirmedVersion);
  const s = v?.scenes.find((x) => x.name === scene);
  if (!s) return { ...base, baseline: null, why: `确认的第 ${p.confirmedVersion} 版没有场景 ${scene}` };
  if (!s.probe) return { ...base, baseline: null, why: `确认的第 ${p.confirmedVersion} 版的场景 ${scene} 没有存页面快照` };
  return { ...base, baseline: `proto:${p.id}:${scene}` };
}

/**
 * The collect result as the extension sent it, checked as untrusted: JSON of at most 3 MB, a tree of
 * nodes with the fields the checkers read, bounded in size and depth. Throws 400 / 413 / 422.
 */
export function parseWalkProbe(text: string, url: string, scene: string | null): Probe {
  if (text.length > WALK_PROBE_CHARS) throw new HttpError(413, "页面太大，快照超过了 3 MB：只走查页面的一块，或者先收起长列表再试");
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new HttpError(400, "页面快照读不了（不是 JSON）");
  }
  let probe: Probe;
  try {
    probe = probeFromResult(value, "browser", url, scene ?? undefined);
  } catch (e) {
    if (e instanceof ProbeError) throw new HttpError(e.status === 422 ? 422 : 400, e.message);
    throw e;
  }
  const viewport = Array.isArray(probe.viewport) && probe.viewport.length === 2 && probe.viewport.every((n) => typeof n === "number" && Number.isFinite(n)) ? probe.viewport : null;
  if (!viewport || typeof probe.dpr !== "number") throw new HttpError(400, "页面快照不完整：缺视口或像素比");
  const stack: { n: unknown; depth: number }[] = [{ n: probe.root, depth: 0 }];
  let count = 0;
  while (stack.length) {
    const { n, depth } = stack.pop()!;
    const node = n as Partial<ProbeNode> | null;
    if (++count > MAX_NODES || depth > MAX_DEPTH) throw new HttpError(413, `页面快照太大（超过 ${MAX_NODES} 个节点或 ${MAX_DEPTH} 层）`);
    if (!node || typeof node !== "object" || typeof node.id !== "string" || typeof node.sel !== "string" || typeof node.tag !== "string"
      || !Array.isArray(node.box) || node.box.length !== 4 || !node.box.every((x) => typeof x === "number")
      || !node.style || typeof node.style !== "object" || Array.isArray(node.style) || !Array.isArray(node.children)
      || (node.text !== undefined && typeof node.text !== "string")) throw new HttpError(400, "页面快照里有形状不对的节点");
    for (const c of node.children) stack.push({ n: c, depth: depth + 1 });
  }
  return probe;
}

/** Selector → node, to show findings with the element's tag and text. */
function nodesBySel(root: ProbeNode): Map<string, ProbeNode> {
  const out = new Map<string, ProbeNode>();
  const stack = [root];
  while (stack.length) {
    const n = stack.pop()!;
    if (n.sel && !out.has(n.sel)) out.set(n.sel, n);
    stack.push(...n.children);
  }
  return out;
}

function shown(f: StoredFinding, kind: WalkFinding["kind"], nodes: Map<string, ProbeNode>): WalkFinding {
  const node = f.node ? nodes.get(f.node) : undefined;
  const text = node?.text?.replace(/\s+/g, " ").trim();
  return {
    id: f.id, check: f.check, kind, rule: f.rule, layer: f.layer, level: f.level, status: f.status,
    ...(f.note ? { note: f.note } : {}), ...(f.expected ? { expected: f.expected } : {}), ...(f.actual ? { actual: f.actual } : {}),
    ...(f.fix ? { fix: f.fix } : {}), ...(f.delta !== undefined ? { delta: f.delta } : {}),
    ...(f.node ? { sel: f.node } : {}), ...(node ? { tag: node.tag } : {}), ...(text ? { text: truncate(text, 80) } : {}),
    ...(node?.comp ? { comp: node.comp.name } : {}),
    ...(f.file ? { src: `${f.file}${f.line ? `:${f.line}` : ""}` } : {}),
  };
}

const checkOf = (c: UiCheck): WalkCheck => ({ id: c.id, outcome: c.outcome, summary: c.summary });

/**
 * Prepare (no `probe`) or walk (with it). The space, the spec and the prototype as above; then the
 * page check, and the comparison when a baseline is given. Kept as checks by the walking person.
 */
export async function walkPage(app: App, userId: string, input: WalkInput): Promise<WalkAnswer> {
  const where = await locate(app, userId, input.url, input.space);
  if ("choose" in where) {
    return {
      state: "choose-space", reason: where.choose, spaces: where.spaces,
      message: where.choose === "many" ? "这个页面对应好几个空间：选一个按它的设计规范走查" : where.spaces.length ? "这个页面还没有对应到空间：选一个按它的设计规范走查（也可以在空间设置的“站点”里把这个地址绑上）" : "这个页面还没有对应到空间，你能看的空间也都没有设计规范",
    };
  }
  const space = spaceOf(where.space);
  const all = await spaceSpecs(app, where.space.id);
  const specs: WalkSpec[] = all.map(({ from: _f, ...x }) => x);
  // The spec: the one asked for, else by the page (a preview's page inside it) and the viewport. The
  // probe's viewport is read first only when a spec goes by width.
  let probe: Probe | null = null;
  if (input.probe !== undefined && !input.spec?.trim() && all.some((s) => s.maxWidth)) probe = parseWalkProbe(input.probe, pageUrl(input.url).href, where.scene);
  const preview = previewOfUrl(pageUrl(input.url).href);
  const which = input.spec?.trim()
    ? { name: (await pickSpaceSpec(app, where.space.id, input.spec)).name }
    : await specNameFor(app, where.space.id, pageWhere(preview ? preview.path : input.url, probe?.viewport[0] ?? input.width));
  let spec: Spec | null;
  try {
    spec = which ? loadSpecNamed(app, which.name) : null;
  } catch (e) {
    if (!(e instanceof SpecError)) throw e;
    return { state: "bad-spec", space, spec: which?.name ?? "", specs, message: `设计规范 ${which?.name ?? ""} 读不了：${e.message}` };
  }
  if (!spec || !which) {
    const why = which ? `（设置里写的 ${which.name} 不在规范库里）` : all.length ? "（这个页面不在任何一份规范的范围里，可以指定用哪一份）" : "";
    return { state: "no-spec", space, specs, message: `空间「${space.name}」还没有设计规范${why}` };
  }
  const target = walkTarget(input.url, where.scene);
  const proto = where.proto ? await protoOffer(app, userId, where.proto, where.scene) : undefined;
  if (input.probe === undefined) {
    return { state: "ready", space, spec: which.name, specs, scene: where.scene, target, collect: { components: compMatchers(spec) }, ...(proto ? { proto } : {}) };
  }

  probe ??= parseWalkProbe(input.probe, pageUrl(input.url).href, where.scene);
  const probeId = saveProbe(app, null, probe, space.id);
  const base = { spaceId: space.id, runId: null, target, scene: where.scene, probeId, spec: which.name, by: userId };
  const r = checkProbe(probe, spec);
  const findings = await carryStatus(app, space.id, target, "page", r.findings);
  const open = findings.filter((f) => f.status === "open");
  const more = Object.values(r.more).reduce((n, x) => n + x, 0);
  const page = await recordCheck(app, {
    ...base, kind: "page", findings, outcome: open.some((f) => f.level === "error") ? "errors" : open.length ? "warned" : "clean",
    summary: { nodes: r.nodes, ...(more ? { note: `另有 ${more} 处同类问题没有逐条列出` } : {}) },
  });
  const nodes = nodesBySel(probe.root);
  const list = (await checkFindings(app, page.id)).map((f) => shown(f, "page", nodes));
  let compare: Extract<WalkAnswer, { state: "done" }>["compare"];
  let compareError: string | undefined;
  if (input.baseline?.trim()) {
    try {
      const readable = await accessibleSpaces(app, userId);
      const baseline = await resolveBaseline(app, { userId, runId: null, spaceId: space.id, canRead: (s) => !readable || readable.includes(s) }, input.baseline.trim());
      const out = await compareAndRecord(app, { ...base, target: `${target} 对照 ${baseline.key}`, actual: probe, actualId: probeId, baseline, spec, specName: which.name });
      const notes = out.text.split("\n").filter((l) => l.startsWith("- ")).map((l) => l.slice(2));
      compare = { ...checkOf(out.check), baseline: baseline.key, label: baseline.label, notes };
      list.push(...(await checkFindings(app, out.check.id)).map((f) => shown(f, "compare", nodes)));
    } catch (e) {
      if (!(e instanceof HttpError)) throw e;
      compareError = e.message;
    }
  }
  return {
    state: "done", space, spec: which.name, specs, scene: where.scene, target, url: probe.url, nodes: r.nodes, probe: probeId,
    ...(probe.note ? { note: probe.note } : {}), page: checkOf(page), ...(compare ? { compare } : {}), ...(compareError ? { compareError } : {}),
    findings: list, ...(proto ? { proto } : {}),
  };
}
