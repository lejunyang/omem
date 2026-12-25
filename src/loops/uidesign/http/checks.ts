import { seqMap } from "../../../core/seq.ts";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { findSpace, listSpaces } from "../../../core/spaces.ts";
import { accessibleSpaces, OWNER } from "../../../core/users.ts";
import { HttpError, truncate } from "../../../core/util.ts";
import { getRun } from "../../../kernel/agent/run/runs.ts";
import { compareProbes, type NodePair } from "../check/compare.ts";
import { checkFindings, listChecks, listFindings, readCheck, updateFindings, type StoredFinding, type UiCheck } from "../checks.ts";
import { findNode, findPairs, pageKey, resolvePairs, selectorPairs } from "../compare-check.ts";
import { specNames } from "../figma-probe.ts";
import { mayFix } from "../fix.ts";
import { readProbe } from "../probe/store.ts";
import { getProto } from "../protos/index.ts";
import { fixPathsOf } from "../protos/repo-proto.ts";
import { readSpec } from "../spec.ts";
import { DEFAULT_TOLERANCE, type ProbeNode, type Spec } from "../types.ts";

/**
 * Interface checks and their findings for the web (docs/v2/loops/ui-design.md §8.5): lists, one check with its
 * findings, batch status changes. Everything keeps to the spaces the person may read; changing a status
 * needs only that the finding's space is readable.
 *
 * For the check page (§15) one check also says, read only: where a style-only delegation could go from
 * it (`fix`: the repositories, whether the person may and why not, the branch the check was of), and for
 * a comparison what it was against (`compare`); `?pairs=1` adds the node pairs it uses, worked out again
 * from the two probes and the pairs kept now.
 */
export function registerUiDesignCheckRoutes(server: FastifyInstance, app: App, who: (req: FastifyRequest) => string) {
  const parse = <S extends z.ZodType>(schema: S, data: unknown): z.output<S> => {
    const r = schema.safeParse(data ?? {});
    if (!r.success) throw new HttpError(400, r.error.issues.slice(0, 5).map((i) => `${i.path.join(".") || "请求"}：${i.message}`).join("；"));
    return r.data;
  };
  const status = z.enum(["open", "fixed", "ignored"]);

  server.get("/api/uidesign/checks", async (req) => {
    const q = parse(z.strictObject({
      space: z.string().max(100).optional(), work: z.string().max(80).optional(), run: z.string().max(80).optional(), target: z.string().max(2000).optional(),
      kind: z.enum(["source", "page", "compare"]).optional(), limit: z.coerce.number().int().min(1).max(200).optional(),
    }), req.query);
    return { checks: await listChecks(app, await accessibleSpaces(app, who(req)), q) };
  });

  server.get("/api/uidesign/checks/:id", async (req) => {
    const { status: s, pairs } = parse(z.strictObject({ status: status.optional(), pairs: z.enum(["1", "true"]).optional() }), req.query);
    const user = who(req);
    const c = await readCheck(app, await accessibleSpaces(app, user), (req.params as { id: string }).id);
    const findings = await checkFindings(app, c.id, s);
    const compare = c.kind === "compare" ? await compareView(app, user, c, pairs ? await checkFindings(app, c.id) : null) : null;
    return { check: c, findings, fix: await fixView(app, user, c), ...(compare ? { compare } : {}) };
  });

  server.get("/api/uidesign/findings", async (req) => {
    const q = parse(z.strictObject({ space: z.string().max(100).optional(), status: status.optional(), limit: z.coerce.number().int().min(1).max(500).optional() }), req.query);
    return { findings: await listFindings(app, await accessibleSpaces(app, who(req)), q) };
  });

  // Batch: [{ id, status, note?, exception? }]; exception (with ignored and a note) proposes the spec exception.
  server.post("/api/uidesign/findings/status", async (req) => {
    const { updates } = parse(z.strictObject({
      updates: z.array(z.strictObject({ id: z.string().min(1).max(80), status, note: z.string().max(1000).optional(), exception: z.boolean().optional() })).min(1).max(500),
    }), req.body);
    const user = who(req);
    return { results: await updateFindings(app, { userId: user, runId: null, conversationId: null }, await accessibleSpaces(app, user), updates) };
  });
}

// ---- 交给修复: where a style-only delegation could go -----------------------------------------------

export type FixTarget = { id: string; name: string; ok: boolean; reason?: string };
export type FixView = {
  /** The repository the check is in (the dialog's default), when it is one. */
  space: string | null;
  /** The branch the check was of: the delegation's work branch in that repository. */
  branch: string | null;
  /** The repositories the person may read, each with whether a style-only delegation can start there and why not (loops/uidesign/fix.ts startFix). */
  spaces: FixTarget[];
};

const MAX_FIX_SPACES = 50;

async function fixView(app: App, userId: string, c: UiCheck): Promise<FixView> {
  const readable = await accessibleSpaces(app, userId);
  const repos = (await listSpaces(app)).filter((s) => s.kind === "repo" && (!readable || readable.includes(s.id))).slice(0, MAX_FIX_SPACES);
  let sandbox: string | null = null;
  if (userId !== OWNER) {
    const { sandboxSupport } = await import("../../../kernel/agent/sandbox/sandbox.ts");
    const sb = sandboxSupport();
    if (!sb.ok) sandbox = `成员发起的要在沙箱里跑，这台机器不能把成员的运行放进沙箱（${sb.reason ?? "没有可用的沙箱"}），请本人发起`;
  }
  const spaces = await seqMap(repos, async (s): Promise<FixTarget> => {
    const reason = !s.rootPath ? "这个仓库空间没有关联 Git 目录"
      : !await mayFix(app, userId, s.id) ? "你在这个仓库没有“只改样式的交办”的权限（uidesign.fix），请本人在成员设置里按仓库打开"
      : !fixPathsOf(s)?.length ? "这个仓库还没有配可以改的路径：在空间设置 → 界面设计里填“只改样式的交办可以改的路径”"
      : sandbox;
    return { id: s.id, name: s.name, ok: !reason, ...(reason ? { reason } : {}) };
  });
  const here = await findSpace(app, c.spaceId);
  return { space: here?.kind === "repo" ? here.id : null, branch: await workBranch(app, c), spaces };
}

/** The work branch of the delegation a check belongs to, in the check's repository (else its first). */
async function workBranch(app: App, c: UiCheck): Promise<string | null> {
  if (!c.workId) return null;
  try {
    const wts = ((await getRun(app, c.workId)).output.worktrees ?? []) as { space?: string; branch?: string }[];
    return (wts.find((w) => w.space === c.spaceId) ?? wts[0])?.branch ?? null;
  } catch {
    return null;
  }
}

// ---- a comparison: its baseline, and the node pairs it uses ------------------------------------------

export type BaselineView = {
  kind: "figma" | "proto" | "probe" | "other";
  raw: string;
  /** Figma: the file and node; proto: the prototype, its version and scene; probe: the probe's page. */
  file?: string; node?: string;
  proto?: string; version?: number; scene?: string; title?: string | null;
  probe?: string; url?: string | null;
};
export type PairSide = { value: string; label: string; found: boolean };
export type UsedPair = { expected: string; actual: string; expectedLabel: string; actualLabel: string; how: "person" | "selector" | "auto"; score: number };
export type CompareView = {
  baseline: BaselineView;
  /** Where people's pairs for this baseline and page are kept (PUT /api/uidesign/pairs takes these back). */
  key: { space: string; baseline: string; page: string; root: string } | null;
  /** With `?pairs=1`: the pairs kept now (people's), each side found or not in the two probes. */
  kept?: { id: string; pairs: { expected: PairSide; actual: PairSide }[]; updatedAt: string } | null;
  /** With `?pairs=1`: the pairs the comparison uses, worked out again (people's first, then matched by selector, then by score). */
  used?: { person: number; selector: number; auto: number; total: number; list: UsedPair[] };
  /** With `?pairs=1`: for each “基准里有、页面里没找到” finding (by its row id), the baseline node — what “指给它” fills in. */
  missing?: Record<string, { id: string; sel: string | null; label: string }>;
  note?: string;
};

const MAX_USED = 300;

/** `proto:<id>:<version>:<scene>`, `figma:<file>:<node>`, `probe:<id>` as parts (lenient: anything else is `other`). */
export function readBaseline(raw: string): BaselineView {
  const proto = /^proto:([^:]+):(\d+):(.+)$/.exec(raw);
  if (proto) return { kind: "proto", raw, proto: proto[1], version: Number(proto[2]), scene: proto[3] };
  const figma = /^figma:([^:]+):(.+)$/.exec(raw);
  if (figma) return { kind: "figma", raw, file: figma[1], node: figma[2] };
  const probe = /^probe:(.+)$/.exec(raw);
  if (probe) return { kind: "probe", raw, probe: probe[1] };
  return { kind: "other", raw };
}
/** What people's pairs are kept under: a prototype's without its version (compare-check.ts Baseline.pairsKey). */
const pairsKeyOf = (b: BaselineView) => (b.kind === "proto" ? `proto:${b.proto}:${b.scene}` : b.raw);

const nodeLabel = (n: ProbeNode | null | undefined, fallback: string) =>
  n ? n.name ?? (n.text ? truncate(n.text.replace(/\s+/g, " "), 24) : null) ?? n.comp?.name ?? `<${n.tag}>` : fallback;

/** No spec (or one that does not read): the default tolerances, as compare-check.ts compares then. */
const NO_SPEC: Spec = {
  name: "", tokens: { version: 1, color: {}, space: [], radius: [], font: { size: [], weight: [] } }, components: [], patterns: [], rules: [], exceptions: [],
  tolerance: DEFAULT_TOLERANCE, readme: "",
};

async function compareView(app: App, userId: string, c: UiCheck, findings: StoredFinding[] | null): Promise<CompareView> {
  const baseline = c.baseline ? readBaseline(c.baseline) : { kind: "other" as const, raw: "" };
  if (baseline.kind === "proto") {
    try {
      const p = await getProto(app, baseline.proto!);
      const readable = await accessibleSpaces(app, userId);
      baseline.title = !readable || readable.includes(p.spaceId) || readable.includes(p.repoSpaceId) ? p.title : null;
    } catch {
      baseline.title = null;
    }
  }
  const actual = c.probeId ? readProbe(app, c.probeId) : null;
  if (baseline.kind === "probe") baseline.url = readProbe(app, baseline.probe!)?.url ?? null;
  const where = actual ? pageKey(actual) : null;
  const key = where && c.baseline ? { space: c.spaceId, baseline: pairsKeyOf(baseline), ...where } : null;
  const view: CompareView = { baseline, key };
  if (!findings) return view;

  const base = c.baselineProbeId ? readProbe(app, c.baselineProbeId) : null;
  if (!actual || !base || !key) return { ...view, kept: null, note: "这次检查的页面快照或基准快照已经不在了，列不出用上的对应关系。" };
  let spec: Spec | null = null;
  try { spec = c.spec ? readSpec(app, c.spec) : null; } catch { /* compared with the default tolerances */ }
  const expected = base.source === "figma" ? specNames(base, spec) : base;

  // The same anchors compare-check.ts picks: the kept pairs, else the selectors found once on each side.
  const kept = await findPairs(app, key.space, key.baseline, key.page, key.root);
  const person = new Set<string>(), bySel = new Set<string>();
  const k = (p: NodePair) => `${p.expected}\u0001${p.actual}`;
  let anchors: NodePair[] | undefined;
  if (kept) {
    const r = resolvePairs(expected, actual, kept.pairs);
    if (r.ids.length) anchors = r.ids;
    for (const p of r.ids) person.add(k(p));
  }
  if (!anchors && expected.source !== "figma" && actual.source !== "figma") {
    const same = selectorPairs(expected, actual);
    if (same.length > 1) {
      anchors = same;
      for (const p of same) bySel.add(k(p));
    }
  }
  const keptView = kept ? {
    id: kept.id, updatedAt: kept.updatedAt,
    pairs: kept.pairs.map((p) => {
      const e = findNode(expected.root, p.expected), a = findNode(actual.root, p.actual);
      return { expected: { value: p.expected, label: nodeLabel(e, p.expected), found: !!e }, actual: { value: p.actual, label: nodeLabel(a, p.actual), found: !!a } };
    }),
  } : null;

  const missing: NonNullable<CompareView["missing"]> = {};
  const prefix = "cmp:compare.component.missing:";
  for (const f of findings) {
    if (f.rule !== "compare.component.missing" || !f.findingId.startsWith(prefix)) continue;
    const id = f.findingId.slice(prefix.length).replace(/:$/, "");
    const n = findNode(expected.root, id);
    missing[f.id] = { id, sel: n?.sel || null, label: nodeLabel(n, f.expected ?? id) };
  }

  let result;
  try {
    result = compareProbes(expected, actual, spec ?? NO_SPEC, anchors ? { pairs: anchors } : {});
  } catch (e) {
    return { ...view, kept: keptView, missing, note: `按现在存下的对应关系对不上：${(e as Error).message}` };
  }
  const index = (root: ProbeNode) => {
    const by = new Map<string, ProbeNode>();
    const stack = [root];
    while (stack.length) {
      const n = stack.pop()!;
      by.set(n.id, n);
      stack.push(...n.children);
    }
    return by;
  };
  const eBy = index(expected.root), aBy = index(actual.root);
  const rank = { person: 0, selector: 1, auto: 2 };
  const all = result.pairs.map((p): UsedPair => {
    const how = person.has(k(p)) ? "person" : bySel.has(k(p)) ? "selector" : "auto";
    return { expected: eBy.get(p.expected)?.sel || p.expected, actual: aBy.get(p.actual)?.sel || p.actual, expectedLabel: nodeLabel(eBy.get(p.expected), p.expected), actualLabel: nodeLabel(aBy.get(p.actual), p.actual), how, score: Math.round(p.score * 100) / 100 };
  });
  // People's first, then by selector, then the matched ones least sure first: those are worth a look.
  all.sort((a, b) => rank[a.how] - rank[b.how] || a.score - b.score);
  const n = (h: UsedPair["how"]) => all.filter((p) => p.how === h).length;
  return {
    ...view, kept: keptView, missing,
    used: { person: n("person"), selector: n("selector"), auto: n("auto"), total: all.length, list: all.slice(0, MAX_USED) },
    note: "按现在存下的对应关系和两份快照重新配了一遍；改过对应关系的话，和这次检查当时用的可能不同。",
  };
}
