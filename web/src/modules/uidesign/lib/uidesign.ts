/**
 * The interface-design pages (modules/uidesign/views/UiDesign*.vue, docs/v2/loops/ui-design.md): the shapes the server sends
 * (src/loops/uidesign/*-http.ts), and the pure parts of the pages — where an item of a merged spec comes
 * from, what a proposal would change, findings grouped by rule, who may press which button, preview
 * links for a scene. Nothing here talks to the server.
 */
import type { ComponentEntry, Finding, Pattern, RuleException, RuleSetting, Spec, Tokens } from "../../../../../src/loops/uidesign/types";
import type { ChangeBlock, ChangeFile } from "../../../ui/diff/ChangeBlocks.vue";

export type { ComponentEntry, Pattern, RuleException, RuleSetting, Spec, Tokens };

// ---- specs ------------------------------------------------------------------------------------

export type SpecFault = { spec?: string; file?: string; field?: string; message: string };
/** A space that uses a spec: by default (`uidesign.spec`) or for some folders or pages (`uidesign.specs`, src/loops/uidesign/spec.ts `SpecUse`). */
export type SpecUse = { id: string; name: string; default?: boolean; label?: string; paths?: string[]; pages?: string[]; maxWidth?: number };
export type SpecEntry = { name: string; extends: string | null; spaces: SpecUse[]; components?: number; patterns?: number; error: SpecFault | null };
/** Where a spec is used, for the list: `示例商城` by default, `示例商城 · 移动端 H5：wap/**、/m/**` for a scope. */
export function specUseText(u: SpecUse): string {
  if (u.default !== false) return u.name;
  const parts = [...(u.paths ?? []), ...(u.pages ?? []), ...(u.maxWidth ? [`视口 ≤${u.maxWidth}px`] : [])];
  return `${u.name}${u.label ? ` · ${u.label}` : ""}${parts.length ? `：${parts.join("、")}` : ""}`;
}
/** A spec's own files as read (src/loops/uidesign/spec.ts RawSpec): only what this spec writes itself. */
export type RawSpec = {
  name: string;
  tokens: Partial<Omit<Tokens, "font">> & { font?: Partial<Tokens["font"]> };
  components: ComponentEntry[];
  patterns: Pattern[];
  rules: { extends?: string; rules?: RuleSetting[]; exceptions?: RuleException[]; tolerance?: Record<string, number>; libraryClasses?: string[] };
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

/** The files a spec may hold, in the order they are shown (src/loops/uidesign/spec.ts checkSpecFile). */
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
  /** Which of several ways made side by side this scene shows; `value`: what picks the scene in the address when it is not the name. */
  option?: string; value?: string;
  shot?: { id: string; url: string } | null; page?: { errors: number; warns: number; nodes: number; top: string[]; check?: string } | null;
  /** The page probe kept of this scene: the baseline of a comparison once the version is confirmed. */
  probe?: string | null;
};
/** The target of the comparison made of a scene after the prototype became production code (src/loops/uidesign/compare-migrated.ts). */
export const migratedTarget = (protoId: string, scene: string) => `proto:${protoId}#scene=${scene}@code`;
/** Multiple versions can share the same scene name. The check must match this work and this baseline. */
export function migrationCheck(c: UiCheck | undefined, proto: string, version: number, scene: string, work: string) {
  return c?.workId === work && c.baseline === `proto:${proto}:${version}:${scene}` ? c : null;
}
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
export type PromotionGroup = {
  version: number | null;
  stages: StageRecord[];
  jobs: { runId?: string; at?: string; status: string; ended: boolean; branch?: string; stages?: StageRecord[] }[];
};
export type ProtoProgress = {
  current: ProtoStage | null; next: ProtoStage | null;
  steps: { stage: ProtoStage; label: string; done: boolean; record: StageRecord | null }[];
  promote: { runId: string; by?: string; at?: string; version?: number; branch?: string; gateCheck?: { command: string; ok: boolean; at: string } } | null;
  canStart?: boolean;
  attempt?: number;
  history?: PromotionGroup[];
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
export function protoActions(p: Pick<UiProto, "status" | "version" | "confirmedVersion" | "carrier" | "busy" | "can">, progress: Pick<ProtoProgress, "next" | "current" | "promote" | "canStart"> | null) {
  const can = p.can ?? { confirm: false, drop: false, promote: false, stage: false, continue: false };
  const live = p.status !== "dropped";
  const latestConfirmed = !!p.version && p.confirmedVersion === p.version;
  return {
    confirm: live && can.confirm && p.version > 0 && !latestConfirmed,
    drop: live && can.drop,
    promote: live && can.promote && p.carrier === "repo" && p.status === "confirmed" && latestConfirmed && (progress?.canStart ?? !progress?.promote),
    // The next stage a person may confirm: migrated comes from the delegation, confirmed from confirming a version.
    stage: live && can.stage && !!p.confirmedVersion && !!progress?.next && progress.next !== "confirmed" && progress.next !== "migrated" ? progress.next : null,
    handOff: live && can.continue,
    handOffBusy: !!p.busy,
  };
}

/**
 * The ways a version shows side by side (its scenes' `option`, in order); empty when it is one way. Such a
 * version is picked from, not confirmed (src/loops/uidesign/protos/index.ts versionOptions).
 */
export function versionOptions(v: Pick<ProtoVersion, "scenes"> | null | undefined): string[] {
  const out = [...new Set((v?.scenes ?? []).map((s) => s.option).filter((o): o is string => !!o))];
  return out.length > 1 ? out : [];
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
/** A style patch tweaked on the preview page (src/loops/uidesign/patches.ts StylePatch). */
export type PatchChange = { prop: string; from: string; to: string; token?: string; offScale?: boolean };
export type StylePatch = {
  selector: string; tag?: string; text?: string; scope: "one" | "all"; count?: number; src?: string; changes: PatchChange[];
  /** The prototyper could not write it back: the comment became an ordinary one. */
  writeback?: { state: "cannot"; note: string; runId: string | null; at: string };
};
export type UiComment = {
  id: string; protoId: string; seq: number; version: number; scene: string | null; selector: string | null; body: string; images: { url: string; title?: string }[];
  author: { userId: string | null; keyId: string | null; name: string }; source: "preview" | "extension" | "lark" | "web"; status: CommentStatus;
  fixedIn: number | null; reply: string | null; replyAt: string | null; createdAt: string; mine: boolean; canManage: boolean;
  patch?: StylePatch | null;
};
/** The properties the panel tweaks, as people call them (the same words as src/loops/uidesign/patches.ts PATCH_PROPS). */
export const PATCH_PROPS: Record<string, string> = {
  "padding-top": "上内边距", "padding-right": "右内边距", "padding-bottom": "下内边距", "padding-left": "左内边距",
  "margin-top": "上外边距", "margin-right": "右外边距", "margin-bottom": "下外边距", "margin-left": "左外边距",
  gap: "间距", "font-size": "字号", "font-weight": "字重", "line-height": "行高",
  color: "文字颜色", "background-color": "背景色", "border-radius": "圆角", width: "宽", height: "高",
};
/** A patch's changes as rows to show: what the property is called, the old and new value, the token the new value is. */
export function patchRows(p: Pick<StylePatch, "changes">): { prop: string; label: string; from: string; to: string; token: string | null; offScale: boolean }[] {
  return p.changes.map((c) => ({ prop: c.prop, label: PATCH_PROPS[c.prop] ?? c.prop, from: c.from || "—", to: c.to, token: c.token?.trim() || null, offScale: !!c.offScale }));
}
/**
 * Where a style patch stands: written back (the comment is done), cannot be written back (it became an
 * ordinary comment, with why), dropped, or waiting to be written back (open, or in the batch now).
 */
export function patchState(c: Pick<UiComment, "status" | "patch">): { key: "written" | "cannot" | "dropped" | "pending"; label: string; tone: string; note: string | null } | null {
  if (!c.patch) return null;
  if (c.status === "done") return { key: "written", label: "已写回", tone: "ok", note: null };
  if (c.patch.writeback?.state === "cannot") return { key: "cannot", label: "写不回", tone: "warn", note: c.patch.writeback.note || null };
  if (c.status === "dropped") return { key: "dropped", label: "不改了", tone: "", note: null };
  return { key: "pending", label: c.status === "doing" ? "在写回" : "待写回", tone: c.status === "doing" ? "accent" : "", note: null };
}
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
  /** A comparison: what the page was compared against (`figma:<file>:<node>`, `proto:<id>:<version>:<scene>`, `probe:<id>`). */
  baseline?: string | null; baselineProbeId?: string | null;
};
/** What one check's detail adds for 交给修复 (src/loops/uidesign/http/checks.ts FixView). */
export type FixTarget = { id: string; name: string; ok: boolean; reason?: string };
export type FixView = { space: string | null; branch: string | null; spaces: FixTarget[] };
/** A comparison's baseline as the server read it (checks-http.ts BaselineView). */
export type BaselineView = {
  kind: "figma" | "proto" | "probe" | "other"; raw: string;
  file?: string; node?: string; proto?: string; version?: number; scene?: string; title?: string | null; probe?: string; url?: string | null;
};
export type NodePair = { expected: string; actual: string };
export type PairSide = { value: string; label: string; found: boolean };
export type UsedPair = { expected: string; actual: string; expectedLabel: string; actualLabel: string; how: "person" | "selector" | "auto"; score: number };
export type CompareView = {
  baseline: BaselineView;
  key: { space: string; baseline: string; page: string; root: string } | null;
  kept?: { id: string; pairs: { expected: PairSide; actual: PairSide }[]; updatedAt: string } | null;
  used?: { person: number; selector: number; auto: number; total: number; list: UsedPair[] };
  missing?: Record<string, { id: string; sel: string | null; label: string }>;
  note?: string;
};
export type CheckDetail = { check: UiCheck; findings: StoredFinding[]; fix?: FixView; compare?: CompareView };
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
  // A prototype's page after it became production code (src/loops/uidesign/compare-migrated.ts).
  m = /^proto:([^#@]+)#scene=([^@]*)@code$/.exec(t);
  if (m) return { text: `原型转正后的页面 · ${m[2]}`, link: `#${udPath("protos", m[1])}`, title: t };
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
/** Comparison rules cannot be written down as exceptions (src/loops/uidesign/checks.ts). */
export const exceptionable = (f: Pick<Finding, "rule">) => !f.rule.startsWith("compare.");

// ---- comparisons ---------------------------------------------------------------------------------

/** The parts of a comparison's findings, in reading order: what is missing or extra first, then the four layers. */
export const COMPARE_PARTS = [
  { key: "missing", label: "基准里有、页面里没找到", hint: "页面上其实有、只是结构或位置不同的，给它配一对对应关系" },
  { key: "extra", label: "页面里多出来的", hint: "基准里没有：页面可能是对的，基准或规范要更新" },
  { key: "component", label: "组件", hint: "是不是那个组件、那个变体" },
  { key: "style", label: "样式", hint: "文字、字号字重行高、颜色、圆角、描边、阴影" },
  { key: "relation", label: "布局关系", hint: "方向、间距、内边距、对齐" },
  { key: "size", label: "尺寸", hint: "固定、撑满、随内容" },
] as const;
export type ComparePart = (typeof COMPARE_PARTS)[number]["key"];
/** Which part a comparison finding belongs to (rules `compare.<layer>.<prop>`; missing and extra are component findings of their own). */
export function comparePart(f: Pick<Finding, "rule" | "layer">): ComparePart | null {
  if (f.rule === "compare.component.missing") return "missing";
  if (f.rule === "compare.component.extra") return "extra";
  const m = /^compare\.(component|style|relation|size)\./.exec(f.rule);
  const layer = m?.[1] ?? f.layer;
  return layer === "component" || layer === "style" || layer === "relation" || layer === "size" ? layer : null;
}
/** What each compared property is called (src/loops/uidesign/check/compare.ts: the second part of `compare.<layer>.<prop>`). */
export const COMPARE_PROP: Record<string, string> = {
  name: "组件", variant: "变体", missing: "没找到", extra: "多出来",
  color: "文字颜色", bg: "背景色", text: "文字", fontSize: "字号", fontWeight: "字重", lineHeight: "行高", radius: "圆角", border: "描边", shadow: "阴影", opacity: "透明度",
  dir: "方向", gap: "间距", pad: "内边距", align: "交叉轴对齐", justify: "主轴对齐",
  width: "宽", height: "高",
};
/** A comparison rule inside its part: just the property's name (“字号”); the part says the layer. */
export function compareRuleText(rule: string): string {
  const m = /^compare\.\w+\.(.+)$/.exec(rule);
  return m ? COMPARE_PROP[m[1]] ?? m[1] : ruleText(rule);
}
export type CompareSection = { part: ComparePart | "other"; label: string; hint: string; groups: FindingGroup[]; count: number; open: number };
/** A comparison's findings by part (missing, extra, the four layers; anything else last), each part's findings by rule. Parts with none are left out. */
export function groupCompare(list: StoredFinding[]): CompareSection[] {
  const by = new Map<string, StoredFinding[]>();
  for (const f of list) {
    const part = comparePart(f) ?? "other";
    by.set(part, [...(by.get(part) ?? []), f]);
  }
  const parts: { key: ComparePart | "other"; label: string; hint: string }[] = [...COMPARE_PARTS, { key: "other", label: "其他", hint: "" }];
  return parts.filter((p) => by.has(p.key)).map((p) => {
    const items = by.get(p.key)!;
    const groups = groupFindings(items).map((g) => ({ ...g, label: compareRuleText(g.rule) }));
    return { part: p.key, label: p.label, hint: p.hint, groups, count: items.length, open: items.filter((f) => f.status === "open").length };
  });
}

/** What a comparison was against, in words, with a link where there is one (a Figma node, the prototype's version and scene). */
export function baselineText(b: BaselineView | null | undefined): { kind: string; text: string; link: string | null; external: boolean } | null {
  if (!b || !b.raw) return null;
  switch (b.kind) {
    case "figma":
      return { kind: "Figma 节点", text: `${b.node}（文件 ${b.file}）`, link: `https://www.figma.com/design/${encodeURIComponent(b.file!)}?node-id=${encodeURIComponent(b.node!.replace(/:/g, "-"))}`, external: true };
    case "proto":
      return { kind: "原型", text: `${b.title ? `「${b.title}」` : b.proto}第 ${b.version} 版 · 场景 ${b.scene}`, link: b.title === null ? null : `#${udPath("protos", b.proto)}?v=${b.version}&scene=${encodeURIComponent(b.scene!)}`, external: false };
    case "probe":
      return { kind: "页面快照", text: b.url ? checkTarget({ target: b.url, scene: null, kind: "page", taskSeq: null }).text : b.probe!, link: null, external: false };
    default:
      return { kind: "基准", text: b.raw, link: null, external: false };
  }
}

export const PAIR_HOW: Record<UsedPair["how"], string> = { person: "人给的", selector: "按相同选择器配的", auto: "按组件、文字和位置配的" };
/** How sure an automatic pair is, in words: the engine pairs from 0.34 up (src/loops/uidesign/check/compare.ts MIN_SCORE). */
export const pairSure = (score: number) => (score >= 0.75 ? "很有把握" : score >= 0.5 ? "比较有把握" : "把握不大");

/** The kept pairs after taking one away (by its place in the list). An empty list removes them on the server. */
export function pairsWithout(list: NodePair[], at: number): NodePair[] {
  return list.filter((_, i) => i !== at);
}
/**
 * The kept pairs with one more: both sides trimmed and non-empty; a baseline node already paired is
 * re-pointed (pairs are one to one), the same pair twice is kept once; `{ error }` says why when it cannot be added.
 */
export function pairsWith(list: NodePair[], add: NodePair): { pairs: NodePair[] } | { error: string } {
  const p = { expected: add.expected.trim(), actual: add.actual.trim() };
  if (!p.expected || !p.actual) return { error: "两边都要填：基准的节点 id 或选择器，页面的节点 id 或选择器" };
  if (p.expected.length > 2000 || p.actual.length > 2000) return { error: "节点写得太长了" };
  const rest = list.filter((x) => x.expected !== p.expected && x.actual !== p.actual);
  if (rest.length >= 200) return { error: "一组最多 200 对" };
  return { pairs: [...rest, p] };
}
/** What “指给它” fills in for a “没找到” finding: the baseline node's selector, else its id (from the server's `missing`, else from the finding's id). */
export function missingNode(f: Pick<StoredFinding, "id" | "findingId" | "rule">, missing: CompareView["missing"]): string | null {
  if (f.rule !== "compare.component.missing") return null;
  const m = missing?.[f.id];
  if (m) return m.sel || m.id;
  const prefix = "cmp:compare.component.missing:";
  return f.findingId.startsWith(prefix) ? f.findingId.slice(prefix.length).replace(/:$/, "") || null : null;
}

// ---- 交给修复 (the style-only delegation, src/loops/uidesign/fix.ts) -----------------------------------------

/** A finding a style-only delegation can work on: it has a place in the source. */
export const fixable = (f: Pick<Finding, "file">) => !!f.file;
/**
 * Whether “交给修复” can be pressed for the picked findings in the chosen repository, and why not: the
 * server's word on the repository (permission, `fixPaths`, a member's sandbox), and at least one picked
 * finding with a file position. `count` is how many of the picked go to the delegation.
 */
export function fixState(picked: Pick<Finding, "file">[], fix: FixView | null | undefined, space: string | null): { ok: boolean; reason: string | null; count: number; skipped: number } {
  const count = picked.filter(fixable).length, skipped = picked.length - count;
  if (!fix) return { ok: false, reason: "这台 omem 的服务端还不支持从检查页交给修复", count, skipped };
  if (!fix.spaces.length) return { ok: false, reason: "你能看的空间里没有仓库空间", count, skipped };
  if (!picked.length) return { ok: false, reason: "先勾选要修的问题", count, skipped };
  if (!count) return { ok: false, reason: "选中的问题都没有源码位置（页面和对照检查的问题多半没有），只改样式的交办要按文件和行去改", count, skipped };
  const target = fix.spaces.find((s) => s.id === space);
  if (!target) return { ok: false, reason: "选一个仓库空间", count, skipped };
  if (!target.ok) return { ok: false, reason: target.reason ?? "这个仓库不能交给修复", count, skipped };
  return { ok: true, reason: null, count, skipped };
}
/** Whether the button shows enabled before a repository is picked: the default one, else any that can. */
export function fixDefault(fix: FixView | null | undefined): string | null {
  if (!fix) return null;
  if (fix.space && fix.spaces.some((s) => s.id === fix.space)) return fix.space;
  return fix.spaces.find((s) => s.ok)?.id ?? fix.spaces[0]?.id ?? null;
}

// ---- the space settings `uidesign` ----------------------------------------------------------------

/** The space setting `uidesign` (src/core/spaces.ts, loops/uidesign/protos/repo-proto.ts): checked by the server when saved. */
/** One entry of `uidesign.specs` (src/loops/uidesign/spec-scope.ts `specScopeSchema`). */
export type SpecScopeSetting = { spec: string; label?: string; paths?: string[]; pages?: string[]; maxWidth?: number };
export type UdSettings = {
  spec?: string;
  specs?: SpecScopeSetting[];
  repoProto?: { command?: string; sceneParam?: string; scenes?: string | string[]; paths?: string | string[]; quickCheck?: string; skill?: string; promote?: { skill?: string; check?: string } };
  playground?: string | { space: string; command?: string; stateParam?: string; quickCheck?: string };
  previewMock?: { set?: string; param?: string };
  /** A repository's paths a style-only delegation may change (src/loops/uidesign/protos/repo-proto.ts fixPathsSchema). */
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
/** The preview commands' names, read as the server reads them (src/kernel/preview/previews.ts `previewCommands`). */
export function previewNames(text: string | undefined): string[] {
  const out: string[] = [];
  for (const raw of (text ?? "").split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^([^:：=/$'"`\s][^:：=/$'"`]*?)\s*[:：]\s*(\S.*)$/.exec(line);
    // `名字@5555` names the command's main port (src/kernel/preview/previews.ts previewCommands): not part of its name.
    out.push(m ? m[1].trim().replace(/\s*@\s*\d{2,5}$/, "") || m[1].trim() : out.length ? `命令 ${out.length + 1}` : "预览");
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
  // A space with specs for some folders of its own does not take its business space's default.
  const scoped = ((here?.settings?.uidesign as UdSettings | undefined)?.specs ?? []).length > 0;
  return of(current) ?? (here?.kind === "repo" && !scoped ? of(here.parentId) : null);
}

/**
 * The specs a space uses for some folders or pages (`uidesign.specs`), as the server picks them: the
 * space's own setting when it has `spec` or `specs`, else a repository's business space's.
 */
export function scopedSpecsForSpace(spaces: { id: string; kind: string; parentId?: string | null; settings?: Record<string, unknown> }[], current: string): string[] {
  const ud = (id: string | null | undefined) => (spaces.find((s) => s.id === id)?.settings?.uidesign ?? {}) as UdSettings;
  const owns = (u: UdSettings) => !!(typeof u.spec === "string" && u.spec.trim()) || !!u.specs?.length;
  const here = spaces.find((s) => s.id === current);
  const from = owns(ud(current)) ? ud(current) : here?.kind === "repo" ? ud(here.parentId) : {};
  return [...new Set((from.specs ?? []).map((e) => e.spec).filter(Boolean))];
}

// ---- the data page: numbers of the design work (GET /api/uidesign/stats, src/loops/uidesign/stats.ts) --------

export type UiDesignStats = {
  from: string; to: string; spaces: string[]; capped: boolean;
  briefs: { total: number; covered: { yes: number; choice: number; no: number }; leadMedianMs: number | null; timed: number; overturned: number; overturnRate: number | null };
  protos: {
    total: number; carriers: { repo: number; page: number; figma: number }; dropped: number; confirmed: number;
    versionsToConfirm: number | null; confirmMedianMs: number | null; stages: { confirmed: number; migrated: number; integrated: number; gated: number };
  };
  checks: {
    source: { total: number; blocked: number; released: number }; page: { total: number; findings: number }; compare: { total: number; findings: number };
    ignored: number; exceptions: { total: number; accepted: number; pending: number; rejected: number };
  };
};
type Figure = { label: string; value: string | number; unit?: string; note?: string; hint?: string };
/** A time as a figure: minutes under two hours, hours under two days, else days; a dash with none. */
export function durationFigure(ms: number | null): { value: string; unit: string } {
  if (ms === null || !Number.isFinite(ms)) return { value: "—", unit: "" };
  const min = ms / 60_000;
  if (min < 120) return { value: String(Math.max(0, Math.round(min))), unit: "分钟" };
  const h = min / 60;
  if (h < 48) return { value: String(Math.round(h * 10) / 10), unit: "小时" };
  return { value: String(Math.round((h / 24) * 10) / 10), unit: "天" };
}
const pctFigure = (v: number | null) => (v === null ? { value: "—", unit: "" } : { value: String(Math.round(v * 1000) / 10), unit: "%" });
const joined = (xs: [string, number][]) => xs.filter(([, n]) => n).map(([w, n]) => `${w} ${n}`).join(" · ");
/**
 * The three parts of the data page's design block, each its figures (for MetricRow) or null when the
 * period has none of it, and the brief judgments as a share (only with at least three briefs: a dial
 * of one or two says nothing).
 */
export function statsFigures(s: UiDesignStats) {
  const b = s.briefs, p = s.protos, c = s.checks;
  const briefs: Figure[] | null = b.total ? [
    { label: "简报", value: b.total, unit: "份", note: joined([["规范覆盖", b.covered.yes], ["有得选", b.covered.choice], ["没覆盖", b.covered.no]]) },
    { label: "从提问到简报（中位）", ...durationFigure(b.leadMedianMs), note: b.timed < b.total ? `${b.timed} 份记了时间` : undefined, hint: "从群里有人问到设计助理交出简报" },
    { label: "被设计同学推翻", ...pctFigure(b.overturnRate), note: b.covered.yes ? `规范覆盖的 ${b.covered.yes} 份里 ${b.overturned} 份` : "没有规范覆盖的简报", hint: "设计同学在规范覆盖的简报上点了“不对，我来看”" },
  ] : null;
  const share = b.total >= 3 ? { labels: ["规范覆盖", "有得选", "没覆盖"], values: [b.covered.yes, b.covered.choice, b.covered.no] } : null;
  const protos: Figure[] | null = p.total ? [
    { label: "原型", value: p.total, unit: "个", note: joined([["仓库", p.carriers.repo], ["独立页面", p.carriers.page], ["Figma", p.carriers.figma], ["放弃", p.dropped]]) },
    { label: "到确认平均几版", value: p.versionsToConfirm === null ? "—" : String(Math.round(p.versionsToConfirm * 10) / 10), unit: p.versionsToConfirm === null ? "" : "版", note: p.confirmed ? `确认了 ${p.confirmed} 个` : "还没有确认的" },
    { label: "从发起到确认（中位）", ...durationFigure(p.confirmMedianMs) },
    { label: "转成正式代码", value: p.stages.migrated, unit: "个", note: joined([["接口接入", p.stages.integrated], ["上线检查通过", p.stages.gated]]) || "还没有接口接入和上线的", hint: "四档完成度：原型确认、前端迁移完成、真实接口接入完成、上线检查通过；到了后一档的也算在前一档里" },
  ] : null;
  const anyCheck = c.source.total + c.page.total + c.compare.total;
  const checks: Figure[] | null = anyCheck ? [
    { label: "源码检查挡住交付", value: c.source.blocked, unit: "次", note: `最后放行 ${c.source.released} 次 · 共查 ${c.source.total} 次`, hint: "交任务时改了界面文件、有错误就不算完成；同一项连续挡三次后第四次放行" },
    { label: "页面检查的问题", value: c.page.findings, unit: "条", note: `${c.page.total} 次检查` },
    { label: "对照检查的问题", value: c.compare.findings, unit: "条", note: `${c.compare.total} 次检查` },
    { label: "忽略的问题", value: c.ignored, unit: "条", note: c.exceptions.total ? `提了 ${c.exceptions.total} 条例外：${joined([["接受", c.exceptions.accepted], ["待定", c.exceptions.pending], ["拒绝", c.exceptions.rejected]])}` : "没有记成例外的", hint: "这段时间被标成忽略的问题；记成例外的会给规范提一条提议，等改规范的人接受" },
  ] : null;
  return { briefs, share, protos, checks, empty: !briefs && !protos && !checks };
}
