/**
 * The comparison check wired up (docs/v2/loops/ui-design.md §8.4): a page probe compared against a baseline
 * with the compare engine (check/compare.ts), kept as a `compare` check whose statuses carry over to
 * the next check of the same target.
 *
 * A baseline is one of three:
 *   - `prb…` (or `probe:prb…`): a probe kept earlier (uidesign_probe, figma_node with save);
 *   - `figma:<file>:<node>` or a Figma link with node-id: the host reads the node with the caller's
 *     Figma connection (figma-probe.ts) and keeps it as a probe;
 *   - `proto:<prototype>[:<version>]:<scene>`: the probe a prototype version kept of that scene; without
 *     a version, the confirmed one.
 *
 * Node pairs people give (the root of a region on each side, by node id or selector) are kept per
 * baseline and page (`uidesign_pairs`: the page's path and the probe's root selector) as selectors, and
 * used again the next time the same baseline meets the same page.
 */
import { seqFlatMap } from "../../core/seq.ts";
import type { App } from "../../core/app.ts";
import { all, one, run } from "../../core/db.ts";
import { HttpError, newId, now, truncate } from "../../core/util.ts";
import { compareProbes, compareText, type CompareResult, type NodePair } from "./check/compare.ts";
import { carryStatus, checkFindings, checkText, recordCheck, type UiCheck } from "./checks.ts";
import { parseFigmaRef, readFigmaProbe, specNames } from "./figma-probe.ts";
import { probeInfo, readProbe, saveProbe } from "./probe/store.ts";
import { DEFAULT_TOLERANCE, type Probe, type ProbeNode, type Spec } from "./types.ts";

export type BaselineRef =
  | { kind: "probe"; id: string }
  | { kind: "figma"; file: string; node: string }
  | { kind: "proto"; id: string; version?: number; scene?: string };

/** What a baseline was given as, or why it cannot be read as one. */
export function parseBaseline(raw: string): BaselineRef {
  const s = raw.trim();
  const probe = /^(?:probe:)?(prb[0-9a-z]{12,40})$/.exec(s);
  if (probe) return { kind: "probe", id: probe[1] };
  const figma = parseFigmaRef(s);
  if (figma) return { kind: "figma", ...figma };
  if (s.startsWith("proto:")) {
    const parts = s.slice(6).split(":");
    const id = parts.shift() ?? "";
    if (!/^udp[0-9a-z]+$/.test(id)) throw new HttpError(400, `原型 id 不对：${id}（写成 proto:<原型 id>[:<版本>]:<场景>）`);
    const version = parts.length > 1 && /^\d+$/.test(parts[0]) ? Number(parts.shift()) : undefined;
    const scene = parts.join(":").trim();
    return { kind: "proto", id, ...(version ? { version } : {}), ...(scene ? { scene } : {}) };
  }
  throw new HttpError(400, `认不出基准：${truncate(s, 200)}。写成页面快照的句柄（prb…）、figma:<文件 key>:<节点 id>（或带 node-id 的 Figma 链接）、proto:<原型 id>[:<版本>]:<场景>`);
}

export type Baseline = {
  probe: Probe;
  /** What the check records as its baseline: `probe:<id>`, `figma:<file>:<node>`, `proto:<id>:<version>:<scene>`. */
  key: string;
  /** What node pairs are kept under: the same, without a prototype's version (pairs outlive versions). */
  pairsKey: string;
  probeId: string | null;
  label: string;
};

export type Caller = { userId: string; runId: string | null; spaceId: string; canRead: (spaceId: string) => boolean };

/** Read a baseline as the caller may: a probe in a space they read, a Figma node with their connection, a prototype they read. */
export async function resolveBaseline(app: App, who: Caller, raw: string): Promise<Baseline> {
  const ref = parseBaseline(raw);
  if (ref.kind === "probe") {
    const info = probeInfo(app, ref.id);
    const probe = info && readProbe(app, ref.id);
    if (!info || !probe || !who.canRead(info.space)) throw new HttpError(404, `没有页面快照 ${ref.id}`);
    return { probe, key: `probe:${ref.id}`, pairsKey: `probe:${ref.id}`, probeId: ref.id, label: `页面快照 ${ref.id}（${probe.url}）` };
  }
  if (ref.kind === "figma") {
    const probe = await readFigmaProbe(app, who.userId, ref.file, ref.node);
    const id = saveProbe(app, who.runId, probe, who.spaceId);
    const key = `figma:${ref.file}:${ref.node}`;
    return { probe, key, pairsKey: key, probeId: id, label: `Figma 节点 ${ref.node}（${ref.file}）` };
  }
  const { readProtoHead, versionOf } = await import("./protos/index.ts");
  const p = await readProtoHead(app, who.userId, ref.id);
  if (!who.canRead(p.repoSpaceId) && !who.canRead(p.spaceId)) throw new HttpError(404, `没有这个原型：${ref.id}`);
  const seq = ref.version ?? p.confirmedVersion;
  if (!seq) throw new HttpError(409, `原型 ${p.id} 还没有确认过版本：写明版本号（proto:${p.id}:<版本>:<场景>），或先确认一版`);
  const v = await versionOf(app, p.id, seq);
  if (!v) throw new HttpError(404, `原型 ${p.id} 没有第 ${seq} 版`);
  const names = v.scenes.map((s) => s.name);
  if (!ref.scene) throw new HttpError(400, `要写场景：proto:${p.id}:${seq}:<场景>，第 ${seq} 版的场景有 ${names.join("、") || "（没有）"}`);
  const scene = v.scenes.find((s) => s.name === ref.scene);
  if (!scene) throw new HttpError(404, `原型 ${p.id} 第 ${seq} 版没有场景 ${ref.scene}；有 ${names.join("、") || "（没有）"}`);
  const probe = scene.probe ? readProbe(app, scene.probe) : null;
  if (!probe) throw new HttpError(409, `原型 ${p.id} 第 ${seq} 版的场景 ${scene.name} 没有存页面快照（出这一版时这台机器没采到页面，或那时还不存快照），不能作基准：再交一版并确认，或用 Figma 节点、页面快照作基准`);
  return { probe, key: `proto:${p.id}:${seq}:${scene.name}`, pairsKey: `proto:${p.id}:${scene.name}`, probeId: scene.probe!, label: `原型「${p.title}」第 ${seq} 版 · ${scene.title ?? scene.name}` };
}

// ---- node pairs ----------------------------------------------------------------------------------

/** A node of the tree by its id, else by its selector. */
export function findNode(root: ProbeNode, value: string): ProbeNode | null {
  let bySel: ProbeNode | null = null;
  const stack = [root];
  while (stack.length) {
    const n = stack.pop()!;
    if (n.id === value) return n;
    if (!bySel && n.sel === value) bySel = n;
    for (let i = n.children.length - 1; i >= 0; i--) stack.push(n.children[i]);
  }
  return bySel;
}

/** Pairs given by node id or selector as the trees' ids (for the engine) and selectors (to keep); the ones not found on each side. */
export function resolvePairs(expected: Probe, actual: Probe, pairs: NodePair[]) {
  const ids: NodePair[] = [], sels: NodePair[] = [], missing: string[] = [];
  for (const p of pairs) {
    const e = findNode(expected.root, p.expected), a = findNode(actual.root, p.actual);
    if (!e) missing.push(`基准里没有 ${p.expected}`);
    if (!a) missing.push(`页面里没有 ${p.actual}`);
    if (!e || !a) continue;
    ids.push({ expected: e.id, actual: a.id });
    sels.push({ expected: e.sel || e.id, actual: a.sel || a.id });
  }
  return { ids, sels, missing };
}

/**
 * The roots, then every node whose selector appears exactly once in each tree, as pairs (node ids):
 * one to one by construction. Below a list of the same selector repeated nothing is paired this way.
 */
export function selectorPairs(expected: Probe, actual: Probe): NodePair[] {
  const index = (root: ProbeNode) => {
    const by = new Map<string, string | null>();
    const stack = [root];
    while (stack.length) {
      const n = stack.pop()!;
      if (n !== root && n.sel) by.set(n.sel, by.has(n.sel) ? null : n.id);
      stack.push(...n.children);
    }
    return by;
  };
  const e = index(expected.root), a = index(actual.root);
  const out: NodePair[] = [{ expected: expected.root.id, actual: actual.root.id }];
  for (const [sel, id] of e) {
    const other = a.get(sel);
    if (id && other) out.push({ expected: id, actual: other });
  }
  return out;
}

/** The page a probe is of, for keeping pairs: its path (a preview's `/pv/<id>` taken off), its scene, and the root selector it was read from. */
export function pageKey(probe: Probe): { page: string; root: string } {
  let path = probe.url;
  const u = URL.parse(probe.url, "http://page.invalid");
  if (u) path = u.pathname.replace(/^\/pv\/[A-Za-z0-9_-]+(?=\/|$)/, "") || "/";
  return { page: `${path}${probe.scene ? `#scene=${probe.scene}` : ""}`, root: probe.root.sel || "body" };
}

export type UiPairs = { id: string; spaceId: string; baseline: string; page: string; root: string; pairs: NodePair[]; createdBy: string; createdAt: string; updatedBy: string; updatedAt: string };
type PairRow = { id: string; space_id: string; baseline: string; page: string; root: string; pairs: string; created_by: string; created_at: string; updated_by: string; updated_at: string };
const toPairs = (r: PairRow): UiPairs => ({
  id: r.id, spaceId: r.space_id, baseline: r.baseline, page: r.page, root: r.root, pairs: JSON.parse(r.pairs) as NodePair[],
  createdBy: r.created_by, createdAt: r.created_at, updatedBy: r.updated_by, updatedAt: r.updated_at,
});
const MAX_PAIRS = 200;

/** The pairs kept for this baseline and page in this space, or null. */
export async function findPairs(app: App, spaceId: string, baseline: string, page: string, root: string): Promise<UiPairs | null> {
  const r = await one<PairRow>(app.db, "select * from uidesign_pairs where space_id = ? and baseline = ? and page = ? and root = ?", spaceId, baseline, page, root);
  return r ? toPairs(r) : null;
}

/** Keep (replace) the pairs of a baseline and a page; an empty list removes them. */
export async function savePairs(app: App, p: { spaceId: string; baseline: string; page: string; root: string; pairs: NodePair[]; by: string }): Promise<UiPairs | null> {
  const clean = p.pairs.filter((x) => x.expected?.trim() && x.actual?.trim()).slice(0, MAX_PAIRS).map((x) => ({ expected: x.expected.trim(), actual: x.actual.trim() }));
  const old = await findPairs(app, p.spaceId, p.baseline, p.page, p.root);
  const at = now();
  if (!clean.length) {
    if (old) await run(app.db, "delete from uidesign_pairs where id = ?", old.id);
    return null;
  }
  if (old) await run(app.db, "update uidesign_pairs set pairs = ?, updated_by = ?, updated_at = ? where id = ?", JSON.stringify(clean), p.by, at, old.id);
  else await run(app.db, "insert into uidesign_pairs(id,space_id,baseline,page,root,pairs,created_by,created_at,updated_by,updated_at) values(?,?,?,?,?,?,?,?,?,?)",
    newId("upr"), p.spaceId, p.baseline, p.page, p.root, JSON.stringify(clean), p.by, at, p.by, at);
  return findPairs(app, p.spaceId, p.baseline, p.page, p.root);
}

/** Pairs kept in the readable spaces (null: all), newest change first; one space at a time by its index. */
export async function listPairs(app: App, spaces: string[] | null, q: { space?: string; baseline?: string; page?: string; limit?: number } = {}): Promise<UiPairs[]> {
  const limit = Math.min(Math.max(q.limit ?? 50, 1), 200);
  if (q.space && spaces && !spaces.includes(q.space)) throw new HttpError(403, "不能看这个空间");
  const inSpace = (s: string) => all<PairRow>(app.db, "select * from uidesign_pairs where space_id = ? order by updated_at desc limit ?", s, limit * 4);
  const rows = q.space ? await inSpace(q.space) : spaces ? await seqFlatMap(spaces, inSpace) : await all<PairRow>(app.db, "select * from uidesign_pairs order by updated_at desc limit ?", limit * 4);
  return rows.filter((r) => (!q.baseline || r.baseline === q.baseline) && (!q.page || r.page === q.page))
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at)).slice(0, limit).map(toPairs);
}

/** One kept set of pairs a person may read; 404 otherwise. */
export async function readPairs(app: App, spaces: string[] | null, id: string): Promise<UiPairs> {
  const r = await one<PairRow>(app.db, "select * from uidesign_pairs where id = ?", id);
  if (!r || (spaces && !spaces.includes(r.space_id))) throw new HttpError(404, `没有这组对应关系：${id}`);
  return toPairs(r);
}

export async function deletePairs(app: App, spaces: string[] | null, id: string) {
  const p = await readPairs(app, spaces, id);
  await run(app.db, "delete from uidesign_pairs where id = ?", p.id);
}

// ---- comparing -----------------------------------------------------------------------------------

/** No spec in the space: compared with the default tolerances, no component override counts as allowed. */
const NO_SPEC: Spec = {
  name: "", tokens: { version: 1, color: {}, space: [], radius: [], font: { size: [], weight: [] } }, components: [], patterns: [], rules: [], exceptions: [],
  tolerance: DEFAULT_TOLERANCE, readme: "",
};

export type CompareInput = {
  spaceId: string; runId: string | null; workId?: string | null; by: string;
  /** What the check is of (carries statuses over to the next check of it). */
  target: string;
  actual: Probe; actualId: string | null;
  baseline: Baseline;
  /** Pairs the caller gave (node ids or selectors): used and kept for next time. None: the kept ones, if any. */
  pairs?: NodePair[];
  spec: Spec | null; specName: string | null;
};
export type CompareOutcome = { check: UiCheck; result: CompareResult; text: string };

/** Compare a page with a baseline and keep it as a `compare` check (statuses carried over by target). */
export async function compareAndRecord(app: App, c: CompareInput): Promise<CompareOutcome> {
  const expected = c.baseline.probe.source === "figma" ? specNames(c.baseline.probe, c.spec) : c.baseline.probe;
  const where = pageKey(c.actual);
  const notes: string[] = [];
  let anchors: NodePair[] | undefined;
  if (c.pairs?.length) {
    const r = resolvePairs(expected, c.actual, c.pairs);
    if (r.missing.length) throw new HttpError(400, `对应关系里有节点找不到：${r.missing.slice(0, 10).join("；")}。节点写 id 或选择器（基准用 uidesign_probe / figma_node 给的树里的，页面用快照里的）`);
    anchors = r.ids;
    await savePairs(app, { spaceId: c.spaceId, baseline: c.baseline.pairsKey, page: where.page, root: where.root, pairs: r.sels, by: c.by });
    notes.push(`用了给出的 ${r.ids.length} 对对应关系，已存下，下次同一个基准对这个页面自动用上`);
  } else {
    const kept = await findPairs(app, c.spaceId, c.baseline.pairsKey, where.page, where.root);
    if (kept) {
      const r = resolvePairs(expected, c.actual, kept.pairs);
      if (r.ids.length) {
        anchors = r.ids;
        notes.push(`用了存下的 ${r.ids.length} 对对应关系（${kept.id}）`);
      }
      if (r.missing.length) notes.push(`存下的对应关系有 ${r.missing.length} 处这次找不到，没用上：${r.missing.slice(0, 3).join("；")}`);
    }
    // Two page trees (a prototype version and its production page, two probes of one page) mostly
    // share selectors: those found once on each side are paired, the roots with them.
    if (!anchors && expected.source !== "figma" && c.actual.source !== "figma") {
      const same = selectorPairs(expected, c.actual);
      if (same.length > 1) {
        anchors = same;
        notes.push(`按两边相同的选择器自动配了 ${same.length - 1} 对节点`);
      }
    }
  }
  let result: CompareResult;
  try {
    result = compareProbes(expected, c.actual, c.spec ?? NO_SPEC, anchors ? { pairs: anchors } : {});
  } catch (e) {
    throw new HttpError(400, `没法对照：${(e as Error).message}`);
  }
  if (!c.spec) notes.push("这个空间没有设计规范：按默认容差比，组件的样式覆盖都不算预期内");
  const findings = await carryStatus(app, c.spaceId, c.target, "compare", result.findings);
  const open = findings.filter((f) => f.status === "open");
  const more = Object.values(result.more).reduce((n, x) => n + x, 0);
  const head = compareText(result, { perRule: 0 }).split("\n")[0];
  const check = await recordCheck(app, {
    spaceId: c.spaceId, runId: c.runId, workId: c.workId ?? null, by: c.by, kind: "compare", target: c.target, scene: c.actual.scene ?? null, spec: c.specName,
    probeId: c.actualId, baseline: c.baseline.key, baselineProbeId: c.baseline.probeId, findings,
    outcome: open.some((f) => f.level === "error") ? "errors" : open.length ? "warned" : "clean",
    summary: { nodes: result.nodes.actual, note: [head, more ? `另有 ${more} 处同类问题没有逐条存` : ""].filter(Boolean).join("；") },
  });
  const lines = [`对照：${c.baseline.label} → ${truncate(c.actual.url, 160)}${c.actual.scene ? `（场景 ${c.actual.scene}）` : ""}`, checkText(check, await checkFindings(app, check.id, "open"))];
  if (notes.length) lines.push(notes.map((n) => `- ${n}`).join("\n"));
  const lost = result.unmatched.expected.length;
  if (lost) {
    const sample = result.unmatched.expected.slice(0, 5).map((id) => {
      const n = findNode(expected.root, id);
      return n ? `${n.name ?? n.comp?.name ?? (n.text ? truncate(n.text, 20) : n.tag)}（${n.sel || n.id}）` : id;
    });
    lines.push(`基准里有 ${lost} 个节点在页面里没配上（如 ${sample.join("、")}）。页面上其实有、只是结构或位置不同的话，可以给出对应关系：uidesign_check 的 pairs=[{expected: 基准节点的 id 或选择器, actual: 页面节点的 id 或选择器}]，一般给区域的根就够，存下后下次自动用上。`);
  }
  return { check, result, text: lines.join("\n\n") };
}
