/**
 * The interface-design pages (views/UiDesign*.vue, docs/v2/ui-design.md): the shapes the server sends
 * (src/uidesign/*-http.ts), and the pure parts of the pages — where an item of a merged spec comes
 * from, what a proposal would change, findings grouped by rule, who may press which button, preview
 * links for a scene. Nothing here talks to the server.
 */
import type { ComponentEntry, Finding, Pattern, RuleException, RuleSetting, Spec, Tokens } from "../../../src/uidesign/types";
import type { ChangeBlock, ChangeFile } from "../components/ChangeBlocks.vue";

export type { ComponentEntry, Pattern, RuleException, RuleSetting, Spec, Tokens };

// ---- specs ------------------------------------------------------------------------------------

export type SpecFault = { spec?: string; file?: string; field?: string; message: string };
export type SpecEntry = { name: string; extends: string | null; spaces: { id: string; name: string }[]; components?: number; patterns?: number; error: SpecFault | null };
/** A spec's own files as read (src/uidesign/spec.ts RawSpec): only what this spec writes itself. */
export type RawSpec = {
  name: string;
  tokens: Partial<Omit<Tokens, "font">> & { font?: Partial<Tokens["font"]> };
  components: ComponentEntry[];
  patterns: Pattern[];
  rules: { extends?: string; rules?: RuleSetting[]; exceptions?: RuleException[]; tolerance?: Record<string, number> };
  readme: string;
  files: string[];
};
export type SpecDetail = { name: string; chain: string[]; own: RawSpec | null; merged: Spec | null; files: Record<string, string>; error: SpecFault | null };

export type SpecChange =
  | { kind: "token"; path: string; value: unknown; reason: string; evidence?: string[] }
  | { kind: "component" | "custom-block"; value: ComponentEntry; reason: string; evidence?: string[] }
  | { kind: "override"; component: string; value: { where: string; props: Record<string, string | number>; reason?: string }; reason: string; evidence?: string[] }
  | { kind: "exception"; value: RuleException; reason: string; evidence?: string[] }
  | { kind: "pattern"; value: Omit<Pattern, "body"> & { body: string }; reason: string; evidence?: string[] }
  | { kind: "rule"; value: RuleSetting; reason: string; evidence?: string[] };
export type SpecProposal = {
  id: string; spec: string; space: string; file: string; kind: SpecChange["kind"]; target: string; change: SpecChange; reason: string; evidence: string[];
  status: "pending" | "accepted" | "rejected"; createdBy: string; createdByName?: string; runId: string | null; conversationId: string | null; createdAt: string;
  decidedBy: string | null; decidedAt: string | null; note: string | null; commit: string | null;
};

/** The files a spec may hold, in the order they are shown (src/uidesign/spec.ts checkSpecFile). */
export const SPEC_FILE_ORDER = ["tokens.json", "components.yaml", "rules.yaml", "README.md"];
export function specFileOrder(files: string[]): string[] {
  const rank = (f: string) => {
    const i = SPEC_FILE_ORDER.indexOf(f);
    if (i >= 0) return i;
    return f.startsWith("patterns/samples/") ? 20 : f.startsWith("patterns/") ? 10 : 30;
  };
  return [...files].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}
/** A file name a person may add (patterns/<id>.md or a sample); null when the server would refuse it. */
export function specFileName(input: string): string | null {
  const f = input.trim().replace(/^\.?\//, "");
  if (SPEC_FILE_ORDER.includes(f)) return f;
  if (/^patterns\/[a-z0-9][a-z0-9-]{0,63}\.md$/.test(f)) return f;
  if (/^patterns\/samples\/[\w.-]{1,80}\.json$/.test(f)) return f;
  return null;
}

/** Which spec of the chain an item comes from: `from` wrote it, `also` changed it on top (a child's override, a rule's level). */
export type Origin = { from: string; also: string[] };
type ItemRef =
  | { kind: "color" | "shadow" | "lineHeight"; key: string }
  | { kind: "scale"; key: "space" | "radius" | "modes" | "font.size" | "font.weight" }
  | { kind: "component" | "pattern" | "rule"; key: string }
  | { kind: "exception"; value: RuleException };

function has(raw: RawSpec | undefined, ref: ItemRef): "full" | "partial" | false {
  if (!raw) return false;
  const t = raw.tokens ?? {};
  switch (ref.kind) {
    case "color": return t.color && ref.key in t.color ? "full" : false;
    case "shadow": return t.shadow && ref.key in t.shadow ? "full" : false;
    case "lineHeight": return t.font?.lineHeight && ref.key in t.font.lineHeight ? "full" : false;
    case "scale": {
      const v = ref.key === "font.size" ? t.font?.size : ref.key === "font.weight" ? t.font?.weight : (t as Record<string, unknown>)[ref.key];
      return v !== undefined ? "full" : false;
    }
    case "component": {
      const c = raw.components?.find((x) => x.name === ref.key);
      if (!c) return false;
      // Only the name and overrides: the child adds overrides to a component it inherits.
      return Object.keys(c).some((k) => k !== "name" && k !== "overrides") ? "full" : "partial";
    }
    case "pattern": return raw.patterns?.some((p) => p.id === ref.key) ? "full" : false;
    case "rule": return raw.rules?.rules?.some((r) => r.id === ref.key) ? "full" : false;
    case "exception": return raw.rules?.exceptions?.some((e) => JSON.stringify(e) === JSON.stringify(ref.value)) ? "full" : false;
  }
}
/**
 * Where an item of the merged spec comes from, given the chain (this spec first, then what it extends)
 * and each one's own files: the spec furthest up the chain that writes it whole, and the ones below
 * that change it on top. null when none of the files we have writes it (an older server, a file that
 * did not read).
 */
export function originOf(ref: ItemRef, chain: string[], owns: Record<string, RawSpec | null | undefined>): Origin | null {
  const writers = chain.map((name) => ({ name, how: has(owns[name] ?? undefined, ref) })).filter((w) => w.how);
  if (!writers.length) return null;
  const whole = [...writers].reverse().find((w) => w.how === "full") ?? writers[writers.length - 1];
  return { from: whole.name, also: writers.filter((w) => w !== whole).map((w) => w.name) };
}
export const originRef = {
  color: (key: string): ItemRef => ({ kind: "color", key }),
  shadow: (key: string): ItemRef => ({ kind: "shadow", key }),
  lineHeight: (key: string): ItemRef => ({ kind: "lineHeight", key }),
  scale: (key: "space" | "radius" | "modes" | "font.size" | "font.weight"): ItemRef => ({ kind: "scale", key }),
  component: (key: string): ItemRef => ({ kind: "component", key }),
  pattern: (key: string): ItemRef => ({ kind: "pattern", key }),
  rule: (key: string): ItemRef => ({ kind: "rule", key }),
  exception: (value: RuleException): ItemRef => ({ kind: "exception", value }),
};
/** “本规范” / “继承自 base” / “base，本规范加了覆盖”. */
export function originText(o: Origin | null, self: string): string {
  if (!o) return "";
  const who = (n: string) => (n === self ? "本规范" : n);
  const head = o.from === self ? "本规范" : `继承自 ${o.from}`;
  return o.also.length ? `${head}，${o.also.map(who).join("、")}改过` : head;
}

/** A color token's value in each theme (a plain string is the same in all). */
export function colorValues(v: string | Record<string, string>, modes: string[] | undefined): { mode: string; value: string }[] {
  if (typeof v === "string") return [{ mode: modes?.length ? "全部" : "", value: v }];
  const order = modes?.length ? [...modes, ...Object.keys(v).filter((m) => !modes.includes(m))] : Object.keys(v);
  return order.filter((m) => m in v).map((mode) => ({ mode, value: v[mode] }));
}
/** A value a browser can paint as a swatch (hex, rgb(), hsl(), a named color); anything else gets no swatch. */
export const paintable = (v: string) => /^(#[0-9a-f]{3,8}|rgba?\(|hsla?\(|oklch\(|[a-z]+$)/i.test(v.trim());

const MODE_LABEL: Record<string, string> = { light: "浅色", dark: "深色" };
export const modeLabel = (m: string) => MODE_LABEL[m] ?? m;

export const RULE_LABEL: Record<string, string> = {
  "token-color": "颜色用 token",
  "spacing-scale": "间距在档位里",
  "font-scale": "字号字重行高在档位里",
  "raw-control": "该用组件的地方手写了",
  "component-override": "覆盖了组件内部样式",
  "text-overflow": "文字被裁掉",
  contrast: "对比度",
  "pattern-consistency": "同一模式的尺寸一致",
};
/** A rule's words, with the id kept for those who know it; compare.<layer>.<prop> for comparisons. */
export function ruleText(id: string): string {
  if (RULE_LABEL[id]) return RULE_LABEL[id];
  const m = /^compare\.(\w+)\.(.+)$/.exec(id);
  if (m) return `对照：${({ component: "组件", style: "样式", relation: "布局关系", size: "尺寸" } as Record<string, string>)[m[1]] ?? m[1]} · ${m[2]}`;
  return id;
}
export const LEVEL_LABEL: Record<string, string> = { error: "错误", warn: "提醒", design: "规范要改", off: "关" };

// ---- proposals ---------------------------------------------------------------------------------

export const PROPOSAL_KIND: Record<SpecChange["kind"], string> = {
  token: "Token", component: "组件", "custom-block": "自有块", override: "允许的覆盖", exception: "例外", pattern: "页面模式", rule: "规则",
};

function tokenPath(path: string): string[] {
  for (const root of ["color", "shadow", "font.lineHeight"]) if (path.startsWith(`${root}.`) && path.length > root.length + 1) return [...root.split("."), path.slice(root.length + 1)];
  return path.split(".");
}
const getIn = (obj: unknown, path: string[]) => path.reduce<unknown>((o, k) => (o && typeof o === "object" ? (o as Record<string, unknown>)[k] : undefined), obj);

/**
 * What a proposal changes, against the spec as merged now: `mode` says whether it replaces an item,
 * adds one, or appends to a list (exceptions, overrides: nothing to compare with).
 */
export function proposalCompare(c: SpecChange, merged: Spec | null): { what: string; mode: "replace" | "add" | "append" | "remove"; current: unknown; next: unknown } {
  switch (c.kind) {
    case "token": {
      const cur = merged ? getIn(merged.tokens, tokenPath(c.path)) : undefined;
      return { what: `token ${c.path}`, mode: c.value === null ? "remove" : cur === undefined ? "add" : "replace", current: cur ?? null, next: c.value };
    }
    case "component":
    case "custom-block": {
      const cur = merged?.components.find((x) => x.name === c.value.name);
      return { what: `${PROPOSAL_KIND[c.kind]} ${c.value.name}`, mode: cur ? "replace" : "add", current: cur ?? null, next: c.value };
    }
    case "override": return { what: `组件 ${c.component} 的允许覆盖`, mode: "append", current: null, next: c.value };
    case "exception": return { what: `规则 ${ruleText(c.value.rule)} 的例外`, mode: "append", current: null, next: c.value };
    case "rule": {
      const cur = merged?.rules.find((r) => r.id === c.value.id);
      return { what: `规则 ${ruleText(c.value.id)}`, mode: cur ? "replace" : "add", current: cur ?? null, next: c.value };
    }
    case "pattern": {
      const cur = merged?.patterns.find((p) => p.id === c.value.id);
      return { what: `页面模式 ${c.value.title || c.value.id}`, mode: cur ? "replace" : "add", current: cur ?? null, next: c.value };
    }
  }
}

/** A value as people read it: YAML-like lines (`key: value`, `- item`), short arrays of scalars inline. */
export function valueText(v: unknown, indent = ""): string {
  if (v === null || v === undefined) return `${indent}（无）`;
  if (typeof v !== "object") return `${indent}${String(v)}`;
  const scalar = (x: unknown) => x === null || typeof x !== "object";
  const inline = (x: unknown): string => (Array.isArray(x) ? `[${x.map(inline).join(", ")}]` : x && typeof x === "object" ? `{ ${Object.entries(x).map(([k, y]) => `${k}: ${inline(y)}`).join(", ")} }` : String(x));
  if (Array.isArray(v)) {
    if (v.every(scalar)) return `${indent}${inline(v)}`;
    return v.map((x) => (scalar(x) ? `${indent}- ${String(x)}` : `${indent}- ${valueText(x, `${indent}  `).trimStart()}`)).join("\n");
  }
  return Object.entries(v as Record<string, unknown>).filter(([, x]) => x !== undefined).map(([k, x]) => {
    if (scalar(x) || (Array.isArray(x) && x.every(scalar)) || (typeof x === "object" && Object.values(x as object).every(scalar) && Object.keys(x as object).length <= 4 && inline(x).length < 60)) {
      const s = typeof x === "string" && x.includes("\n") ? `|\n${x.split("\n").map((l) => `${indent}  ${l}`).join("\n")}` : inline(x);
      return `${indent}${k}: ${s}`;
    }
    return `${indent}${k}:\n${valueText(x, `${indent}  `)}`;
  }).join("\n");
}

/** Line blocks of two texts, in order: unchanged, removed, added (a longest-common-subsequence on lines). */
export function lineBlocks(before: string, after: string): ChangeBlock[] {
  const a = before ? before.split("\n") : [], b = after ? after.split("\n") : [];
  // Small texts (one spec item): the plain table is fine.
  const n = a.length, m = b.length;
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  const out: ChangeBlock[] = [];
  let i = 0, j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) out.push({ kind: "same", text: a[i++] }), j++;
    else if (j < m && (i >= n || lcs[i][j + 1] > lcs[i + 1][j])) out.push({ kind: "add", text: b[j++] });
    else out.push({ kind: "del", text: a[i++] });
  }
  return out;
}
/** A proposal's before and after, for ChangeBlocks: a page pattern's body by paragraphs, the rest as YAML-like lines. */
export function proposalFile(p: Pick<SpecProposal, "file" | "change">, merged: Spec | null): ChangeFile {
  const cmp = proposalCompare(p.change, merged);
  const isPattern = p.change.kind === "pattern";
  const asText = (v: unknown) => {
    if (v === null || v === undefined) return "";
    if (!isPattern) return valueText(v);
    const { body, ...meta } = v as Pattern;
    return `${valueText(meta)}\n\n${body.trim()}`;
  };
  const before = cmp.mode === "append" || cmp.mode === "add" ? "" : asText(cmp.current);
  const after = cmp.mode === "remove" ? "" : asText(cmp.next);
  const blocks: ChangeBlock[] = isPattern ? paragraphBlocks(before, after) : lineBlocks(before, after);
  const counts = { removed: blocks.filter((x) => x.kind === "del").length, added: blocks.filter((x) => x.kind === "add").length, rewrite: 0 };
  return { path: p.file, name: cmp.what, status: !before ? "added" : !after ? "removed" : "changed", format: isPattern ? "md" : "text", counts, blocks };
}
/** Stands for a line break inside a paragraph while paragraphs are compared as lines. */
const SEP = String.fromCharCode(0x2028);
function paragraphBlocks(before: string, after: string): ChangeBlock[] {
  const split = (s: string) => (s ? s.split(/\n{2,}/) : []);
  const join = (xs: string[]) => xs.map((x) => x.split("\n").join(SEP)).join("\n");
  return lineBlocks(join(split(before)), join(split(after))).map((x) => ({ ...x, text: x.text.split(SEP).join("\n") }));
}

// ---- briefs ------------------------------------------------------------------------------------

export type BriefCovered = "yes" | "choice" | "no";
export type BriefStatus = "answered" | "waiting" | "decided" | "overturned" | "replaced";
export type UiBrief = {
  id: string; spaceId: string; runId: string | null; conversationId: string | null; chatId: string | null; askedBy: string; itemId: string | null;
  designer: string; designerName?: string; requester: string; title: string; covered: BriefCovered; pattern: string | null; decide: string | null; answer: string | null;
  background: string; flow: string; states: string[]; options: { label: string; note?: string; proto?: string; image?: string }[];
  status: BriefStatus; askId: string | null; overturned: boolean; decision: string | null; askedAt: string | null; leadMs: number | null;
  createdAt: string; updatedAt: string; decidedAt: string | null; itemTitle?: string | null;
};
export const COVERED: Record<BriefCovered, { label: string; tone: string }> = {
  yes: { label: "规范覆盖", tone: "ok" }, choice: { label: "有得选", tone: "accent" }, no: { label: "没覆盖", tone: "warn" },
};
export const BRIEF_STATUS: Record<BriefStatus, { label: string; tone: string }> = {
  answered: { label: "已按规范答复", tone: "" }, waiting: { label: "等设计同学", tone: "warn" }, decided: { label: "已定", tone: "ok" },
  overturned: { label: "设计同学要亲自看", tone: "warn" }, replaced: { label: "已被新简报替换", tone: "" },
};
/** 3 分钟 / 2 小时 / 1 天 3 小时. */
export function durationText(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "";
  const min = Math.round(ms / 60_000);
  if (min < 1) return "不到 1 分钟";
  if (min < 60) return `${min} 分钟`;
  const h = Math.floor(min / 60), m = min % 60;
  if (h < 24) return m && h < 10 ? `${h} 小时 ${m} 分钟` : `${h} 小时`;
  const d = Math.floor(h / 24), hh = h % 24;
  return hh ? `${d} 天 ${hh} 小时` : `${d} 天`;
}

// ---- prototypes --------------------------------------------------------------------------------

export type ProtoStatus = "drafting" | "review" | "confirmed" | "dropped";
export type ProtoStage = "confirmed" | "migrated" | "integrated" | "gated";
export type ProtoScene = {
  name: string; title?: string; path: string; url: string | null; opened: boolean | null; status?: number; note?: string;
  shot?: { id: string; url: string } | null; page?: { errors: number; warns: number; nodes: number; top: string[] } | null;
};
export type ProtoChecks = {
  quick: { command: string; ok: boolean; code: number; ms: number; tail: string } | null;
  lint: { errors: number; warns: number; files: number; text: string } | { skipped: string };
  pages: { captured: number; errors: number; warns: number; note?: string };
  scenes: { total: number; opened: number; failed: number; unchecked: number };
};
export type ProtoVersion = {
  id: string; protoId: string; seq: number; commit: string; runId: string | null; note: string; scenes: ProtoScene[]; checks: ProtoChecks; files: string[];
  failing: boolean; askIds: string[]; confirmedBy: string | null; confirmedAt: string | null; createdAt: string;
};
export type StageRecord = { stage: ProtoStage; by: string; via: "person" | "host"; at: string; version?: number; commit?: string; runId?: string; check?: { command: string; ok: boolean }; note?: string; byName?: string };
export type ProtoCan = { confirm: boolean; drop: boolean; promote: boolean; stage: boolean; continue: boolean };
export type UiProto = {
  id: string; spaceId: string; repoSpaceId: string; title: string; request: string; createdBy: string; conversationId: string | null; itemId: string | null; briefId: string | null;
  designer: string | null; carrier: "repo" | "page" | "figma"; branch: string; base: string | null; status: ProtoStatus; version: number; confirmedVersion: number | null;
  previewId: string | null; runId: string | null; createdAt: string; updatedAt: string; stage: ProtoStage | null;
  handoff: { done: string; version: number } | null;
  /** Added for the web (protos-http.ts): names, the item's title, whether the prototyper is at work, what the viewer may do. */
  createdByName?: string; designerName?: string | null; itemTitle?: string | null; busy?: boolean; can?: ProtoCan;
};
export type ProtoProgress = {
  current: ProtoStage | null; next: ProtoStage | null;
  steps: { stage: ProtoStage; label: string; done: boolean; record: StageRecord | null }[];
  promote: { runId: string; by: string; at: string; version: number; branch?: string; gateCheck?: { command: string; ok: boolean; at: string } } | null;
};
export type ProtoDetail = UiProto & { versions: ProtoVersion[]; progress: ProtoProgress; packageText?: string | null; package?: { id: string; url: string } | null };

export const PROTO_STATUS: Record<ProtoStatus, { label: string; tone: string }> = {
  drafting: { label: "做第一版", tone: "accent" }, review: { label: "等确认", tone: "warn" }, confirmed: { label: "已确认", tone: "ok" }, dropped: { label: "已放弃", tone: "" },
};
export const CARRIER: Record<UiProto["carrier"], string> = { repo: "仓库", page: "独立页面", figma: "Figma" };
export const STAGES: { stage: ProtoStage; label: string; short: string }[] = [
  { stage: "confirmed", label: "原型确认", short: "确认" },
  { stage: "migrated", label: "前端迁移完成", short: "迁移" },
  { stage: "integrated", label: "真实接口接入完成", short: "接口" },
  { stage: "gated", label: "上线检查通过", short: "上线" },
];
/** How many of the four stages are reached (0–4). */
export const stageCount = (s: ProtoStage | null) => (s ? STAGES.findIndex((x) => x.stage === s) + 1 : 0);

/** Which buttons a prototype shows, from what the server says the viewer may do and where it stands. */
export function protoActions(p: Pick<UiProto, "status" | "version" | "confirmedVersion" | "carrier" | "busy" | "can">, progress: Pick<ProtoProgress, "next" | "current" | "promote"> | null) {
  const can = p.can ?? { confirm: false, drop: false, promote: false, stage: false, continue: false };
  const live = p.status !== "dropped";
  const latestConfirmed = !!p.version && p.confirmedVersion === p.version;
  return {
    confirm: live && can.confirm && p.version > 0 && !latestConfirmed,
    drop: live && can.drop,
    promote: live && can.promote && p.carrier === "repo" && p.status === "confirmed" && latestConfirmed && !progress?.promote,
    // The next stage a person may confirm: migrated comes from the delegation, confirmed from confirming a version.
    stage: live && can.stage && !!p.confirmedVersion && !!progress?.next && progress.next !== "confirmed" && progress.next !== "migrated" ? progress.next : null,
    handOff: live && can.continue,
    handOffBusy: !!p.busy,
  };
}

/** A scene's address with one more query parameter (a preview ticket `t`, a key `k`), keeping its fragment. */
export function withParam(url: string, key: string, value: string): string {
  const hashAt = url.indexOf("#");
  const head = hashAt < 0 ? url : url.slice(0, hashAt), hash = hashAt < 0 ? "" : url.slice(hashAt);
  return `${head}${head.includes("?") ? "&" : "?"}${encodeURIComponent(key)}=${encodeURIComponent(value)}${hash}`;
}
/** The value of a parameter in an address the server gave (`…/pv/<id>/?t=abc`). */
export function paramOf(url: string, key: string): string | null {
  const q = url.split("#")[0].split("?")[1];
  return q ? new URLSearchParams(q).get(key) : null;
}

export type CommentStatus = "open" | "doing" | "done" | "dropped";
export type UiComment = {
  id: string; protoId: string; seq: number; version: number; scene: string | null; selector: string | null; body: string; images: { url: string; title?: string }[];
  author: { userId: string | null; keyId: string | null; name: string }; source: "preview" | "extension" | "lark" | "web"; status: CommentStatus;
  fixedIn: number | null; reply: string | null; replyAt: string | null; createdAt: string; mine: boolean; canManage: boolean;
};
export const COMMENT_STATUS: Record<CommentStatus, { label: string; tone: string }> = {
  open: { label: "待改", tone: "warn" }, doing: { label: "在改", tone: "accent" }, done: { label: "改好了", tone: "ok" }, dropped: { label: "不改了", tone: "" },
};
export const COMMENT_SOURCE: Record<UiComment["source"], string> = { preview: "预览页", extension: "浏览器扩展", lark: "飞书", web: "网页" };
/** The comments that belong to a version and scene: those made there, plus (on the latest version) earlier ones not done yet. */
export function commentsFor(list: UiComment[], version: number, scene: string | null, latest: number): UiComment[] {
  return list.filter((c) => (scene === null || c.scene === null || c.scene === scene) && (c.version === version || (version === latest && c.version < version && (c.status === "open" || c.status === "doing" || c.fixedIn === version))));
}

// ---- checks ------------------------------------------------------------------------------------

export type CheckKind = "source" | "page" | "compare";
export type CheckOutcome = "clean" | "warned" | "errors" | "blocked" | "released" | "unchecked";
export type UiCheck = {
  id: string; spaceId: string; runId: string | null; workId: string | null; taskSeq: number | null; kind: CheckKind; target: string; scene: string | null; spec: string | null;
  probeId: string | null; outcome: CheckOutcome; summary: { error: number; warn: number; design: number; ignored: number; files?: number; nodes?: number; note?: string };
  createdBy: string; createdAt: string;
};
export type StoredFinding = Omit<Finding, "id"> & { id: string; findingId: string; check: string; spaceId: string; statusBy: string | null; statusAt: string | null; updatedAt: string };
export const CHECK_KIND: Record<CheckKind, string> = { source: "源码", page: "页面", compare: "对照" };
export const OUTCOME: Record<CheckOutcome, { label: string; tone: string }> = {
  clean: { label: "没有问题", tone: "ok" }, warned: { label: "只有提醒", tone: "" }, errors: { label: "有错误", tone: "danger" },
  blocked: { label: "挡住了交付", tone: "danger" }, released: { label: "挡了三次后放行", tone: "warn" }, unchecked: { label: "没查（规范读不了）", tone: "warn" },
};
export const FINDING_STATUS: Record<Finding["status"], string> = { open: "开着", fixed: "已改", ignored: "已忽略" };

/** What a check looked at, in words: the delegation's task, a run, a page and its scene. */
export function checkTarget(c: Pick<UiCheck, "target" | "scene" | "kind" | "taskSeq">): { text: string; link: string | null; title: string } {
  const t = c.target;
  let m = /^task:([^:]+):T(\d+)(?:@(.+))?$/.exec(t);
  if (m) return { text: `交办的修改项 T${m[2]}${m[3] ? ` · ${m[3]}` : ""}`, link: `#/code/${m[1]}`, title: t };
  m = /^work:([^@]+)(?:@(.+))?$/.exec(t);
  if (m) return { text: `交办的改动${m[2] ? ` · ${m[2]}` : ""}`, link: `#/code/${m[1]}`, title: t };
  m = /^run:([^@]+)(?:@(.+))?$/.exec(t);
  if (m) return { text: `运行的改动${m[2] ? ` · ${m[2]}` : ""}`, link: `#/runs/${m[1]}`, title: t };
  const [addr] = t.split("#scene=");
  let text = addr;
  try {
    const u = new URL(addr);
    text = `${u.pathname.replace(/^\/pv\/[^/]+/, "") || "/"}${u.search}`;
  } catch { /* not a URL: as it is */ }
  return { text, link: null, title: t };
}

const LEVEL_RANK: Record<string, number> = { error: 0, warn: 1, design: 2 };
export type FindingGroup = { rule: string; label: string; level: Finding["level"]; items: StoredFinding[]; open: number };
/** Findings by rule, the groups with errors first (then more open ones), and within a group by severity, file and line. */
export function groupFindings(list: StoredFinding[]): FindingGroup[] {
  const by = new Map<string, StoredFinding[]>();
  for (const f of list) by.set(f.rule, [...(by.get(f.rule) ?? []), f]);
  const groups = [...by].map(([rule, items]) => {
    const sorted = [...items].sort((a, b) => LEVEL_RANK[a.level] - LEVEL_RANK[b.level] || (a.file ?? a.node ?? "").localeCompare(b.file ?? b.node ?? "") || (a.line ?? 0) - (b.line ?? 0));
    return { rule, label: ruleText(rule), level: sorted[0].level, items: sorted, open: items.filter((f) => f.status === "open").length };
  });
  return groups.sort((a, b) => LEVEL_RANK[a.level] - LEVEL_RANK[b.level] || b.open - a.open || a.label.localeCompare(b.label));
}
/** Filters of the finding list. */
export type FindingFilter = { status: Finding["status"] | ""; level: Finding["level"] | ""; rule: string };
export function filterFindings(list: StoredFinding[], f: FindingFilter): StoredFinding[] {
  return list.filter((x) => (!f.status || x.status === f.status) && (!f.level || x.level === f.level) && (!f.rule || x.rule === f.rule));
}
/** Where a finding is: `file:line` for the source, the selector for a page. */
export const findingPlace = (f: Pick<Finding, "file" | "line" | "node">) => (f.file ? `${f.file}${f.line ? `:${f.line}` : ""}` : f.node ?? "");
/** Comparison rules cannot be written down as exceptions (src/uidesign/checks.ts). */
export const exceptionable = (f: Pick<Finding, "rule">) => !f.rule.startsWith("compare.");

// ---- the space settings `uidesign` ----------------------------------------------------------------

/** The space setting `uidesign` (src/core/spaces.ts, uidesign/repo-proto.ts): checked by the server when saved. */
export type UdSettings = {
  spec?: string;
  repoProto?: { command?: string; sceneParam?: string; scenes?: string | string[]; paths?: string | string[]; quickCheck?: string; skill?: string; promote?: { skill?: string; check?: string } };
  playground?: string | { space: string; command?: string; stateParam?: string; quickCheck?: string };
  previewMock?: { set?: string; param?: string };
  /** A repository's paths a style-only delegation may change (src/uidesign/repo-proto.ts fixPathsSchema). */
  fixPaths?: string | string[];
};
const emptyish = (v: unknown): boolean =>
  v === undefined || v === null || (typeof v === "string" && !v.trim()) || (Array.isArray(v) && !v.length) || (typeof v === "object" && !Array.isArray(v) && !Object.keys(v as object).length);
function prune(v: unknown): unknown {
  if (Array.isArray(v)) return v.map((x) => (typeof x === "string" ? x.trim() : x)).filter((x) => !emptyish(x));
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) {
      const p = prune(x);
      if (!emptyish(p)) out[k] = p;
    }
    return out;
  }
  return typeof v === "string" ? v.trim() : v;
}
/**
 * Set one field of `uidesign` (`["repoProto", "paths"]`, `["playground", "space"]`…) and drop what is left
 * empty, so a half-cleared form saves as no setting rather than one the server refuses. A playground
 * written as just its space id is read as `{ space }`. undefined: nothing left.
 */
export function setUd(cur: UdSettings | undefined, path: string[], value: unknown): UdSettings | undefined {
  const next = JSON.parse(JSON.stringify(cur ?? {})) as Record<string, unknown>;
  if (typeof next.playground === "string") next.playground = { space: next.playground };
  let at = next;
  for (const k of path.slice(0, -1)) at = (at[k] && typeof at[k] === "object" ? at[k] : (at[k] = {})) as Record<string, unknown>;
  at[path[path.length - 1]] = value;
  const out = prune(next) as UdSettings;
  return emptyish(out) ? undefined : out;
}
/** A list of globs as lines to edit, and back. */
export const globLines = (v: string | string[] | undefined) => (Array.isArray(v) ? v.join("\n") : v ?? "");
export const linesGlob = (text: string) => text.split("\n").map((l) => l.trim()).filter(Boolean);
/** The preview commands' names, read as the server reads them (src/agents/previews.ts `previewCommands`). */
export function previewNames(text: string | undefined): string[] {
  const out: string[] = [];
  for (const raw of (text ?? "").split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^([^:：=/$'"`\s][^:：=/$'"`]*?)\s*[:：]\s*(\S.*)$/.exec(line);
    out.push(m ? m[1].trim() : out.length ? `命令 ${out.length + 1}` : "预览");
  }
  return out;
}

// ---- the pages' addresses ------------------------------------------------------------------------

export type UdTab = "specs" | "briefs" | "protos" | "checks";
export const UD_TABS: { id: UdTab; label: string }[] = [
  { id: "specs", label: "规范" },
  { id: "briefs", label: "简报" },
  { id: "protos", label: "原型" },
  { id: "checks", label: "检查" },
];
/** `/uidesign/<tab>/<id>`: which tab and which object; an unknown tab is the specs. */
export function udRoute(path: string): { tab: UdTab; id: string } {
  const m = /^\/uidesign(?:\/([^/?#]+))?(?:\/([^?#]+))?/.exec(path);
  const tab = (UD_TABS.some((t) => t.id === m?.[1]) ? m![1] : "specs") as UdTab;
  let id = m?.[2] ?? "";
  try { id = decodeURIComponent(id); } catch { /* as it is */ }
  return { tab, id };
}
export const udPath = (tab: UdTab, id?: string) => `/uidesign/${tab}${id ? `/${encodeURIComponent(id)}` : ""}`;

/** The spaces a design list asks for: the business space and its repositories (a repository's prototypes count in its business space). */
export function udSpaces(spaces: { id: string; kind: string; parentId?: string | null }[], current: string): string[] {
  const here = spaces.find((s) => s.id === current);
  const top = here?.kind === "repo" && here.parentId ? here.parentId : current;
  return [top, ...spaces.filter((s) => s.parentId === top && s.kind === "repo").map((s) => s.id)];
}
/** The spec the current space uses: its own setting, else its business space's (a repository). */
export function specForSpace(spaces: { id: string; kind: string; parentId?: string | null; settings?: Record<string, unknown> }[], current: string): string | null {
  const of = (id: string | null | undefined) => {
    const v = (spaces.find((s) => s.id === id)?.settings?.uidesign as { spec?: unknown } | undefined)?.spec;
    return typeof v === "string" && v.trim() ? v.trim() : null;
  };
  const here = spaces.find((s) => s.id === current);
  return of(current) ?? (here?.kind === "repo" ? of(here.parentId) : null);
}
