import type { CompiledInterface } from "../mock-compile.ts";
import { applyMockPatch } from "../mock-compile.ts";
import type { MockChoices } from "../mock-session.ts";
import type { MockContent, MockInterface, MockJson, MockVariant } from "../mock-set.ts";
import type { MockProposalPreview, MockSnapshot } from "../mock-sync-types.ts";
import type { DiffLine } from "../../ui/code.ts";

// Mock 三处界面（侧边栏、DevTools 编辑器、管理页）共用的纯函数：怎么叫一个变体、命中原因、出处，
// 接口按路径分组，流程排成一串，两段 JSON 的逐行差异，提议怎么画成改动卡，草稿改了几处、怎么在新版本上重新套。
// 这里不碰 chrome API，测试在 mock-view.test.ts。

type Variant = MockVariant;
type From = NonNullable<MockInterface["from"]>;

/** 变体按“怎么返回”分四种：固定返回、透传后改、脚本、断网。透传不带补丁也算透传后改（什么都不改）。 */
export type VariantKind = "fixed" | "patch" | "script" | "fail";
export function variantKind(variant: Variant): VariantKind {
  if (variant.fail) return "fail";
  if (variant.script) return "script";
  if (variant.passthrough || variant.patch !== undefined) return "patch";
  return "fixed";
}
export const VARIANT_KIND_LABEL: Record<VariantKind, string> = { fixed: "固定返回", patch: "透传后改", script: "脚本", fail: "断网" };

/** 变体列表右边那一小格：状态码、“补丁”、“脚本”、“断网”、“采样”。 */
export function variantTag(variant: Variant): string {
  const kind = variantKind(variant);
  if (kind === "fail") return "断网";
  if (kind === "script") return "脚本";
  if (kind === "patch") return variant.patch === undefined ? "真实" : "补丁";
  return String(variant.status ?? 200);
}

/** 代码出处的引用是 omem 材料的行（src:<材料 id>#L起-L止）：写成“第 12–40 行”，材料 id 留给链接 */
export function codeRef(ref: string): { source: string | null; text: string } {
  const match = /^src:([\w-]+)#L(\d+)-L(\d+)$/.exec(ref);
  if (!match) return { source: null, text: ref };
  return { source: match[1], text: match[2] === match[3] ? `第 ${match[2]} 行` : `第 ${match[2]}–${match[3]} 行` };
}

/** 出处的一句话：采样（时间）、代码（文件和行）、仓库已有的 Mock（仓库和路径）、手工。 */
export function fromLabel(from: From | undefined): string {
  if (!from) return "";
  if (from.kind === "sample") return `采样 · ${shortTime(from.at)}`;
  if (from.kind === "code") return `代码 · ${codeRef(from.ref).text}`;
  if (from.kind === "repo-mock") return `仓库已有的 Mock · ${from.repo}/${from.path}`;
  return "手工";
}

/** ISO 时间写成 HH:mm（同一天里看几点就够）；解析不了原样返回。 */
export function shortTime(at: string | number): string {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return String(at);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/** 命中记录和编译结果里“为什么用这个变体”。 */
export function reasonLabel(reason: CompiledInterface["reason"], content?: MockContent): string {
  const name = (list: Array<{ id: string; label: string }> | undefined) => list?.find((item) => item.id === reason.id)?.label ?? reason.id ?? "";
  switch (reason.kind) {
    case "dimension": {
      const dimension = content?.dimensions.find((item) => item.id === reason.id);
      const value = dimension?.values.find((item) => item.id === reason.value)?.label ?? reason.value;
      return `维度 ${dimension?.label ?? reason.id}${value ? "：" + value : ""}`;
    }
    case "switch":
      return `开关 ${name(content?.switches)}`;
    case "flow": {
      const flow = content?.flows.find((item) => item.id === reason.id);
      const state = reason.value ? (flow ? flowStateLabel(flow, reason.value) : reason.value) : "";
      return `流程 ${flow?.label ?? reason.id}${state ? "：" + state : ""}`;
    }
    case "override":
      return "临时覆盖";
    default:
      return "默认";
  }
}

/** 接口按路径的前两段分组（/api/refunds、/api/merchants），只有一段或不是 / 开头的放“其他”；组内保持集里的顺序。 */
export function groupInterfaces<T extends { match: { path: string } }>(interfaces: readonly T[]): Array<{ group: string; items: T[] }> {
  const groups = new Map<string, T[]>();
  for (const item of interfaces) {
    const parts = item.match.path.split("/").filter(Boolean);
    const group = item.match.path.startsWith("/") && parts.length >= 2 ? "/" + parts.slice(0, 2).join("/") : "其他";
    groups.set(group, [...(groups.get(group) ?? []), item]);
  }
  const named = [...groups.entries()].filter(([group]) => group !== "其他");
  const other = groups.get("其他");
  return [...named.map(([group, items]) => ({ group, items })), ...(other ? [{ group: "其他", items: other }] : [])];
}

/** 接口一行的写法：GraphQL 带操作名，否则是路径。 */
export function interfaceTitle(api: Pick<MockInterface, "match">): string {
  return api.match.operationName ? `${api.match.path} · ${api.match.operationName}` : api.match.path;
}

/** 流程的状态按 initial 开始、顺着第一条 goto 排；走不到的状态接在后面，不丢。 */
export function flowChain(flow: MockContent["flows"][number]): string[] {
  const order: string[] = [];
  let current: string | undefined = flow.initial;
  while (current && !order.includes(current) && flow.states.some((state) => state.id === current)) {
    order.push(current);
    current = flow.states.find((state) => state.id === current)?.on?.find((step) => step.goto)?.goto;
  }
  for (const state of flow.states) if (!order.includes(state.id)) order.push(state.id);
  return order;
}

/** 流程状态给人看的名字：有 label 用 label，没有写 id */
export function flowStateLabel(flow: Pick<MockContent["flows"][number], "states">, id: string): string {
  return flow.states.find((state) => state.id === id)?.label || id;
}

/**
 * 现在这组选择要用的登录态档案（场景的 loginProfile 和选中的维度取值的 loginProfile，同一个名字只列一次）。
 * 扩展只提示、给“切过去”，不自动切：切登录态会改这个站点的 Cookie 和存储，要本人点。
 */
export function mockLoginProfiles(content: MockContent, choice: MockChoices | undefined): Array<{ name: string; from: string }> {
  const list: Array<{ name: string; from: string }> = [];
  const add = (name: string | undefined, from: string) => {
    if (name && !list.some((item) => item.name === name)) list.push({ name, from });
  };
  const scene = content.scenes.find((item) => item.id === choice?.scene);
  add(scene?.loginProfile, `场景「${scene?.label}」`);
  for (const dimension of content.dimensions) {
    const value = dimension.values.find((item) => item.id === choice?.dimensions[dimension.id]);
    add(value?.loginProfile, `${dimension.label}「${value?.label}」`);
  }
  return list;
}

/** 当前场景和“已改动”：手动改过维度或开关，和场景写的不一样了。 */
export function sceneState(content: MockContent, choice: MockChoices | undefined): { scene: MockContent["scenes"][number] | null; changed: boolean } {
  const scene = content.scenes.find((item) => item.id === choice?.scene) ?? null;
  if (!scene || !choice) return { scene, changed: false };
  const dims = scene.dimensions ?? {};
  const sameDims = Object.keys({ ...dims, ...choice.dimensions }).every((key) => dims[key] === choice.dimensions[key]);
  const on = new Set(scene.switches ?? []);
  const sameSwitches = content.switches.every((item) => (choice.switches[item.id] ?? false) === on.has(item.id));
  return { scene, changed: !sameDims || !sameSwitches };
}

/** 现在开着的开关：手动开关优先，没动过的看场景。 */
export function switchOn(choice: MockChoices | undefined, id: string): boolean {
  return choice?.switches[id] ?? false;
}

/** 美化成两格缩进的 JSON；不是 JSON 值（undefined）时空串。 */
export function jsonText(value: MockJson | undefined): string {
  return value === undefined ? "" : JSON.stringify(value, null, 2);
}

/**
 * 两段文字的逐行差异（最长公共子序列）。行数很多时（超过 2000×2000 格）退成“全删再全加”，
 * 免得几万行的响应体把界面卡住：差异块本来就只适合看几处改动。
 */
export function lineDiff(before: string, after: string): DiffLine[] {
  const a = before === "" ? [] : before.split("\n");
  const b = after === "" ? [] : after.split("\n");
  // 头尾相同的行先剥掉，LCS 只算中间
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const midA = a.slice(head, a.length - tail);
  const midB = b.slice(head, b.length - tail);
  const same = (text: string): DiffLine => ({ kind: "same", text });
  const out: DiffLine[] = a.slice(0, head).map(same);
  if (midA.length * midB.length > 4_000_000) {
    out.push(...midA.map((text) => ({ kind: "del" as const, text })), ...midB.map((text) => ({ kind: "add" as const, text })));
  } else {
    const rows = midA.length + 1;
    const cols = midB.length + 1;
    const table = new Uint32Array(rows * cols);
    for (let i = midA.length - 1; i >= 0; i--) {
      for (let j = midB.length - 1; j >= 0; j--) {
        table[i * cols + j] = midA[i] === midB[j] ? table[(i + 1) * cols + j + 1] + 1 : Math.max(table[(i + 1) * cols + j], table[i * cols + j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < midA.length && j < midB.length) {
      if (midA[i] === midB[j]) {
        out.push(same(midA[i]));
        i++;
        j++;
      } else if (table[(i + 1) * cols + j] >= table[i * cols + j + 1]) out.push({ kind: "del", text: midA[i++] });
      else out.push({ kind: "add", text: midB[j++] });
    }
    while (i < midA.length) out.push({ kind: "del", text: midA[i++] });
    while (j < midB.length) out.push({ kind: "add", text: midB[j++] });
  }
  out.push(...a.slice(a.length - tail).map(same));
  return out;
}

/** 透传后改的预览：真实响应套上补丁以后和原来的差异。真实正文不是 JSON 时说明套不上。 */
export function patchPreview(real: string, patch: MockJson | undefined): { lines: DiffLine[]; error?: string } {
  let parsed: MockJson;
  try {
    parsed = JSON.parse(real) as MockJson;
  } catch {
    return { lines: [], error: "最近的真实响应不是 JSON，补丁套不上（页面会拿到原响应）" };
  }
  const before = jsonText(parsed);
  return { lines: lineDiff(before, patch === undefined ? before : jsonText(applyMockPatch(parsed, patch))) };
}

/** 提议里的一项改动画成一张卡：标题、依据、差异的标题和行。 */
export interface ProposalCard {
  title: string;
  reason: string;
  evidence: string;
  head: string;
  lines: DiffLine[];
}

const CHANGE_TITLE: Record<string, string> = {
  create: "新建一个集",
  sites: "改用在哪些站点",
  interface: "接口",
  variant: "变体",
  dimension: "维度",
  dimensionValue: "维度取值",
  switch: "开关",
  flow: "流程",
  scene: "场景"
};

/** 依据一行：出处加理由。 */
function evidenceOf(from: From | undefined, reason: string): string {
  if (!from) return reason;
  if (from.kind === "code") return `依据代码 ${codeRef(from.ref).text}`;
  if (from.kind === "sample") return `依据 ${shortTime(from.at)} 的真实响应`;
  if (from.kind === "repo-mock") return `依据仓库里的 Mock ${from.repo}/${from.path}`;
  return reason;
}

/** 一项改动前后的对象：从基础集和提议结果里各取同一个 id 的那一项。 */
function pick(content: MockContent | undefined, change: Record<string, unknown>): { before: unknown; after: unknown; title: string; head: string } {
  const value = change.value as { id?: string; label?: string } | undefined;
  const id = value?.id;
  const find = <T extends { id: string }>(list: T[] | undefined, key = id) => list?.find((item) => item.id === key);
  switch (change.kind) {
    case "variant": {
      const apiId = String(change.interface ?? "");
      const api = find(content?.interfaces, apiId);
      const label = api?.label ?? apiId;
      const before = find(api?.variants);
      return { before, after: undefined, title: `给「${label}」${before ? "改" : "加"}一个变体`, head: `${api ? api.match.method + " " + interfaceTitle(api) : label} · ${value?.label ?? id}` };
    }
    case "dimensionValue": {
      const dimension = find(content?.dimensions, String(change.dimension ?? ""));
      const before = find(dimension?.values);
      return { before, after: undefined, title: `给维度「${dimension?.label ?? change.dimension}」${before ? "改" : "加"}一个取值`, head: `${dimension?.label ?? ""} · ${value?.label ?? id}` };
    }
    case "interface": {
      const before = find(content?.interfaces);
      const api = change.value as MockInterface;
      return { before, after: undefined, title: `${before ? "改" : "加"}接口「${api.label}」`, head: `${api.match.method} ${interfaceTitle(api)}` };
    }
    case "sites":
      return { before: undefined, after: change.sites, title: CHANGE_TITLE.sites, head: "用在哪些站点" };
    case "create":
      return { before: undefined, after: { name: change.name, sites: change.sites }, title: `新建集「${change.name}」`, head: String(change.name ?? "") };
    default: {
      const list = { dimension: content?.dimensions, switch: content?.switches, flow: content?.flows, scene: content?.scenes }[change.kind as "dimension"] as Array<{ id: string }> | undefined;
      const before = find(list);
      const kind = CHANGE_TITLE[String(change.kind)] ?? String(change.kind);
      return { before, after: undefined, title: `${before ? "改" : "加"}${kind}「${value?.label ?? id}」`, head: `${kind} · ${value?.label ?? id}` };
    }
  }
}

/** 去掉出处字段再比：出处单独在“依据”里写，放进差异只会让每一项都“变了”。 */
function stripFrom(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const { from: _from, ...rest } = value as Record<string, unknown>;
  return rest;
}

/** 提议的每项改动画成改动卡。变体只比响应体（看得懂），没有响应体的比整个变体。 */
export function proposalCards(base: MockContent | undefined, preview: Pick<MockProposalPreview, "changes">): ProposalCard[] {
  return preview.changes.map((change) => {
    const { before, after, title, head } = pick(base, change);
    const next = after ?? stripFrom(change.value);
    const prev = stripFrom(before);
    const bodyOnly = change.kind === "variant" && (next as Variant | undefined)?.body !== undefined;
    const text = (value: unknown) => (value === undefined ? "" : JSON.stringify(bodyOnly ? (value as Variant).body : value, null, 2) ?? "");
    return { title, reason: String(change.reason ?? ""), evidence: evidenceOf(change.from, String(change.reason ?? "")), head, lines: lineDiff(text(prev), text(next)) };
  });
}

/** 内容里可以按 id 增删改的五类，草稿改了几处、重新套都按它们逐项比。 */
const LISTS = ["interfaces", "dimensions", "switches", "flows", "scenes"] as const;
type ListName = (typeof LISTS)[number];

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** 草稿和上一版相比改了几处：名字、站点、仓库各算一处；五类里每加、删、改一项算一处（接口里改了几个变体也只算这一个接口）。 */
export function countDraftChanges(base: MockSnapshot | null, draft: MockSnapshot): number {
  if (!base) return 1;
  let count = 0;
  if (base.name !== draft.name) count++;
  if (!same(base.sites, draft.sites)) count++;
  if (base.repo !== draft.repo) count++;
  for (const list of LISTS) {
    const before = new Map(base.content[list].map((item) => [item.id, item]));
    const after = new Map(draft.content[list].map((item) => [item.id, item]));
    for (const [id, item] of after) if (!same(before.get(id), item)) count++;
    for (const id of before.keys()) if (!after.has(id)) count++;
  }
  return count;
}

/**
 * 保存遇到 409（别人先存了一版）时“在新版本上重新套一次”：以别人存的那版为底，
 * 只把本人相对上一版改过的项（按 id 的加、删、改，以及名字、站点、仓库）搬上去；本人没动的项用新版的。
 * 两边改了同一项时本人的覆盖新版的（界面会先列出这些项让本人看）。
 */
export function rebaseDraft(base: MockSnapshot, mine: MockSnapshot, current: MockSnapshot): { draft: MockSnapshot; clashes: string[] } {
  const clashes: string[] = [];
  const pickField = <K extends "name" | "repo" | "sites">(key: K): MockSnapshot[K] => {
    if (same(base[key], mine[key])) return current[key];
    if (!same(base[key], current[key]) && !same(mine[key], current[key])) clashes.push(key === "name" ? "名字" : key === "repo" ? "仓库" : "站点");
    return mine[key];
  };
  const content = structuredClone(current.content);
  for (const list of LISTS) {
    const before = new Map<string, unknown>(base.content[list].map((item) => [item.id, item]));
    const theirs = new Map<string, unknown>(current.content[list].map((item) => [item.id, item]));
    const items = content[list] as Array<{ id: string; label?: string }>;
    for (const item of mine.content[list] as Array<{ id: string; label?: string }>) {
      if (same(before.get(item.id), item)) continue;
      if (theirs.has(item.id) && !same(before.get(item.id), theirs.get(item.id)) && !same(theirs.get(item.id), item)) clashes.push(item.label ?? item.id);
      const at = items.findIndex((entry) => entry.id === item.id);
      if (at >= 0) items[at] = structuredClone(item);
      else items.push(structuredClone(item));
    }
    for (const id of before.keys()) {
      if (mine.content[list].some((item) => item.id === id)) continue;
      const at = items.findIndex((entry) => entry.id === id);
      if (at >= 0) items.splice(at, 1);
    }
  }
  return { draft: { name: pickField("name"), sites: pickField("sites"), repo: pickField("repo"), content }, clashes };
}

/** 校验报错的路径（Zod 的 issue.path）写成人看得懂的位置：接口「退款列表」的变体「多条」。 */
export function issueTarget(content: MockContent, path: ReadonlyArray<PropertyKey>): string {
  const [list, index, ...rest] = path;
  const names: Record<ListName, string> = { interfaces: "接口", dimensions: "维度", switches: "开关", flows: "流程", scenes: "场景" };
  if (typeof list !== "string" || !(list in names) || typeof index !== "number") return path.join(".");
  const item = (content[list as ListName] as Array<{ id: string; label?: string }>)[index];
  let text = `${names[list as ListName]}「${item?.label ?? item?.id ?? index + 1}」`;
  if (list === "interfaces" && rest[0] === "variants" && typeof rest[1] === "number") {
    const variant = (item as MockInterface | undefined)?.variants[rest[1]];
    text += `的变体「${variant?.label ?? variant?.id ?? rest[1] + 1}」`;
    rest.splice(0, 2);
  }
  return rest.length ? `${text} · ${rest.join(".")}` : text;
}

/** 新的 id：前缀加最小的没用过的序号（集里的 id 只要在同类里不重复）。 */
export function nextId(existing: ReadonlyArray<{ id: string }>, prefix: string): string {
  const used = new Set(existing.map((item) => item.id));
  for (let n = 1; ; n++) if (!used.has(`${prefix}-${n}`)) return `${prefix}-${n}`;
}

/** 有多少场景用到了这个变体：场景的维度取值、开关里指到它的都算。 */
export function scenesUsingVariant(content: MockContent, interfaceId: string, variantId: string): number {
  const dims = content.dimensions.flatMap((dimension) => dimension.values.filter((value) => value.variants[interfaceId] === variantId).map((value) => [dimension.id, value.id] as const));
  const switches = new Set(content.switches.filter((item) => item.variants[interfaceId] === variantId).map((item) => item.id));
  return content.scenes.filter((scene) => dims.some(([dimension, value]) => scene.dimensions?.[dimension] === value) || (scene.switches ?? []).some((id) => switches.has(id))).length;
}

/** 从一条真实请求建接口和一个“真实”变体（网络页的“加到 Mock 集”）。路径里像 id 的段换成 :id。 */
export function interfaceFromRequest(
  request: { method: string; url: string; status: number; mimeType?: string; body?: string; at?: number; pageUrl?: string },
  existing: ReadonlyArray<{ id: string }>
): MockInterface {
  const url = new URL(request.url);
  const path = url.pathname
    .split("/")
    .map((segment) => (/^\d+$/.test(segment) || /^[0-9a-f]{8,}(-[0-9a-f]{4,})*$/i.test(segment) || (segment.length >= 20 && /\d/.test(segment) && /^[\w-]+$/.test(segment)) ? ":id" : segment))
    .join("/");
  const from = { kind: "sample" as const, at: new Date(request.at ?? Date.now()).toISOString(), pageUrl: request.pageUrl ?? url.origin + "/" };
  let body: MockJson | undefined;
  if (request.body !== undefined) {
    try {
      body = JSON.parse(request.body) as MockJson;
    } catch {
      body = request.body;
    }
  }
  const method = request.method.toUpperCase();
  const variant: Variant =
    body === undefined
      ? { id: "real", label: "真实", from, passthrough: true }
      : { id: "real", label: "真实", from, status: request.status || 200, body, ...(request.mimeType ? { headers: { "content-type": request.mimeType } } : {}) };
  return { id: nextId(existing, "api"), label: `${method} ${path}`.slice(0, 200), from, match: { method, path, host: url.hostname }, variants: [variant] };
}

/** 导入的 JSON：一份完整的集（name、sites、repo、content），校验交给调用方用 schema 做。 */
export function snapshotFromImport(raw: unknown): MockSnapshot {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("文件里不是一个 Mock 集");
  const data = raw as Partial<MockSnapshot>;
  if (typeof data.name !== "string" || !data.name.trim()) throw new Error("缺少集的名字（name）");
  if (!Array.isArray(data.sites) || !data.sites.length) throw new Error("缺少用在哪些站点（sites）");
  if (!data.content || typeof data.content !== "object") throw new Error("缺少内容（content）");
  return { name: data.name, sites: data.sites, repo: typeof data.repo === "string" ? data.repo : null, content: data.content as MockContent };
}

/**
 * 采样生成的场景（后台 sampleScene：每个接口一个“真实”变体、一个开关选中它们、一个场景打开这个开关）并进已有的集：
 * 方法和路径都对得上的接口只加一个变体，对不上的整条加进来；开关和场景各自取不重复的 id，场景名用本人起的。
 * 不改已有的项，所以在别人存过的新版本上再套一次也不会冲掉别人的改动。
 */
export function mergeSampledScene(base: MockContent, sampled: MockContent, label: string): { content: MockContent; sceneId: string } {
  const content = structuredClone(base);
  const bindings: Record<string, string> = {};
  for (const api of sampled.interfaces) {
    const variant = api.variants[0];
    if (!variant) continue;
    const found = content.interfaces.find((item) => item.match.method === api.match.method && item.match.path === api.match.path && !item.match.operationName);
    if (found) {
      const id = nextId(found.variants, "real");
      found.variants.push({ ...variant, id, label: `${variant.label} · ${label}`.slice(0, 200) });
      bindings[found.id] = id;
    } else {
      const id = content.interfaces.some((item) => item.id === api.id) ? nextId(content.interfaces, "api") : api.id;
      content.interfaces.push({ ...api, id });
      bindings[id] = variant.id;
    }
  }
  const switchId = nextId(content.switches, "sampled");
  const sceneId = nextId(content.scenes, "sample");
  const scene = sampled.scenes[0];
  content.switches.push({ id: switchId, label: `采样：${label}`.slice(0, 200), variants: bindings });
  content.scenes.push({ ...(scene ?? {}), id: sceneId, label, switches: [switchId] });
  return { content, sceneId };
}

/** 导出文件名：集名去掉文件名里不能用的字符。 */
export function exportFileName(name: string): string {
  return `${name.replace(/[\\/:*?"<>|\s]+/g, "-").replace(/^-+|-+$/g, "") || "mock"}.mock.json`;
}
