import type { MockContent, MockInterface, MockJson, MockVariant } from "./mock-set.ts";

type Bindings = Record<string, string>;

export interface SetSelection {
  scene?: string;
  dimensions: Bindings;
  /** 只记录手动调整，false 可单独关闭场景带来的开关。 */
  switches: Record<string, boolean>;
  flows: Bindings;
  overrides: Record<string, string | MockVariant>;
  remembered: Record<string, MockJson>;
}

export interface CompiledInterface {
  setId: string;
  interfaceId: string;
  interfaceLabel: string;
  reason: { kind: "default" | "dimension" | "switch" | "flow" | "override"; id?: string; value?: string };
  match: MockInterface["match"];
  variant: MockVariant;
}

type Flow = MockContent["flows"][number];
type MockRequest = { url: string; method: string; body?: string };

export function emptySetSelection(): SetSelection {
  return { dimensions: {}, switches: {}, flows: {}, overrides: {}, remembered: {} };
}

function currentState(flow: Flow, selection: SetSelection) {
  const selected = selection.flows[flow.id];
  return flow.states.find(state => state.id === selected) ?? flow.states.find(state => state.id === flow.initial)!;
}

function isObject(value: MockJson | undefined): value is { [key: string]: MockJson } {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** 整个字符串只有一个占位符时保留 JSON 类型，嵌入文本时转成字符串。 */
function render(value: MockJson, variables: Record<string, MockJson>): MockJson {
  if (Array.isArray(value)) return value.map(item => render(item, variables));
  if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, render(item, variables)]));
  if (typeof value !== "string") return value;
  const single = /^\{\{([\w-]+)\}\}$/.exec(value);
  if (single && Object.hasOwn(variables, single[1])) return variables[single[1]];
  return value.replace(/\{\{([\w-]+)\}\}/g, (token, name: string) => {
    if (!Object.hasOwn(variables, name)) return token;
    const item = variables[name];
    return typeof item === "string" ? item : JSON.stringify(item);
  });
}

function renderVariant(variant: MockVariant, variables: SetSelection["remembered"]): MockVariant {
  if (!Object.keys(variables).length) return variant;
  return {
    ...variant,
    ...(variant.body !== undefined && { body: render(variant.body, variables) }),
    ...(variant.patch !== undefined && { patch: render(variant.patch, variables) }),
  };
}

/** 先编译各集自己的选择，绝不让同名接口、维度或流程读到另一个集的选择。 */
export function compileMockSets(sets: { id: string; content: MockContent }[], selections: Record<string, SetSelection>): CompiledInterface[] {
  const entries: CompiledInterface[] = [];
  // 后加入的集优先匹配；同集按接口声明顺序，允许把更具体的匹配放在前面。
  for (const { id, content } of [...sets].reverse()) {
    const selection = Object.hasOwn(selections, id) ? selections[id] : emptySetSelection();
    const scene = content.scenes.find(item => item.id === selection.scene);
    const dimensions = { ...scene?.dimensions, ...selection.dimensions };
    const switches = new Set(scene?.switches);
    const bindings = new Map<string, string>();
    const reasons = new Map<string, CompiledInterface["reason"]>();
    function apply(values: Bindings | undefined, reason: CompiledInterface["reason"]) {
      for (const [api, variant] of Object.entries(values ?? {})) { bindings.set(api, variant); reasons.set(api, reason); }
    }
    for (const dimension of content.dimensions) {
      apply(dimension.values.find(value => value.id === dimensions[dimension.id])?.variants, { kind: "dimension", id: dimension.id, value: dimensions[dimension.id] });
    }
    for (const item of content.switches) {
      const enabled = Object.hasOwn(selection.switches, item.id) ? selection.switches[item.id] : switches.has(item.id);
      if (enabled) apply(item.variants, { kind: "switch", id: item.id });
    }
    for (const flow of content.flows) {
      const state = currentState(flow, selection);
      apply(state.variants, { kind: "flow", id: flow.id, value: state.id });
    }
    for (const api of content.interfaces) {
      // 标签页的覆盖可能来自旧版集。变体已删时回到当前集的选择。
      const override = Object.hasOwn(selection.overrides, api.id) ? selection.overrides[api.id] : undefined;
      const temporary = (typeof override === "string" ? api.variants.find(item => item.id === override) : override);
      const chosen = api.variants.find(item => item.id === bindings.get(api.id));
      const variant = temporary ?? chosen ?? api.variants[0];
      if (variant) entries.push({ setId: id, interfaceId: api.id, interfaceLabel: api.label,
        reason: temporary ? { kind: "override" } : chosen ? reasons.get(api.id)! : { kind: "default" },
        match: api.match, variant: renderVariant(variant, selection.remembered) });
    }
  }
  return entries;
}

/** 读宿主 schema 支持的 $.field[0] 路径；缺字段与显式 null 分开。 */
function atPath(value: MockJson | undefined, path: string): MockJson | undefined {
  for (const [, field, index] of path.matchAll(/\.([\w-]+)|\[(\d+)\]/g)) {
    if (index !== undefined) {
      if (!Array.isArray(value)) return undefined;
      value = value[Number(index)];
    } else {
      if (!isObject(value) || !Object.hasOwn(value, field)) return undefined;
      value = value[field];
    }
  }
  return value;
}

function readBody(body?: string): MockJson | undefined {
  if (!body) return undefined;
  try { return JSON.parse(body); } catch { return undefined; }
}

/** JSON 对象的键顺序与空白由发送方决定，不影响字段相等。 */
function jsonEquals(value: MockJson | undefined, expected: MockJson): boolean {
  if (value === expected) return true;
  if (Array.isArray(expected)) return Array.isArray(value) && value.length === expected.length &&
    expected.every((item, index) => jsonEquals(value[index], item));
  if (!isObject(value) || !isObject(expected)) return false;
  return Object.keys(expected).length === Object.keys(value).length &&
    Object.entries(expected).every(([key, item]) => Object.hasOwn(value, key) && jsonEquals(value[key], item));
}

/** :id 只匹配一个非空路径段；其余字符按字面量匹配。 */
function matchesPath(pattern: string, path: string[]) {
  const parts = pattern.split("/");
  return parts.length === path.length && parts.every((part, i) =>
    /^:[\w-]+$/.test(part) ? path[i].length > 0 : part === path[i]);
}

export function matchMockInterface(entries: CompiledInterface[], request: MockRequest): CompiledInterface | undefined {
  const url = URL.parse(request.url);
  if (!url) return undefined;
  const path = url.pathname.split("/");
  const method = request.method.toUpperCase();
  let body: MockJson | undefined;
  let read = false;
  return entries.find(({ match }) => {
    if (match.method !== method || (match.host && match.host.toLowerCase() !== url.hostname) || !matchesPath(match.path, path)) return false;
    if (!Object.entries(match.query ?? {}).every(([key, value]) => url.searchParams.getAll(key).includes(value))) return false;
    if (!match.operationName && !match.body?.length) return true;
    if (!read) {
      body = readBody(request.body);
      read = true;
    }
    if (match.operationName) {
      const operation = method === "GET" ? url.searchParams.get("operationName") : isObject(body) && body.operationName;
      if (operation !== match.operationName) return false;
    }
    return !match.body || match.body.every(rule => jsonEquals(atPath(body, rule.jsonPath), rule.equals));
  });
}

/** JSON Merge Patch（RFC 7396）：对象递归、null 成员删除、数组和标量整值替换。 */
export function applyMockPatch(target: MockJson, patch: MockJson): MockJson {
  if (!isObject(patch)) return patch;
  const result = new Map(Object.entries(isObject(target) ? target : {}));
  for (const [key, item] of Object.entries(patch)) {
    if (item === null) result.delete(key);
    else result.set(key, applyMockPatch(result.get(key) ?? null, item));
  }
  return Object.fromEntries(result);
}

/** 调用方在响应交付后，对命中集调用一次。每条流程只从本次响应前的状态走一步。 */
export function advanceMockFlows(content: MockContent, selection: SetSelection,
  hit: { interfaceId: string; variant: { id: string } }, body?: string): SetSelection {
  const flows: Bindings = {};
  const remembered: Record<string, MockJson> = {};
  let request: MockJson | undefined;
  let parsed = false;
  for (const flow of content.flows) {
    const on = currentState(flow, selection).on?.find(item => item.interface === hit.interfaceId && item.variant === hit.variant.id);
    if (!on) continue;
    if (on.goto) flows[flow.id] = on.goto;
    if (on.remember && !parsed) {
      request = readBody(body);
      parsed = true;
    }
    for (const [key, path] of Object.entries(on.remember ?? {})) {
      const value = atPath(request, path);
      if (value !== undefined) remembered[key] = value;
    }
  }
  if (!Object.keys(flows).length && !Object.keys(remembered).length) return selection;
  return { ...selection, flows: { ...selection.flows, ...flows }, remembered: { ...selection.remembered, ...remembered } };
}
