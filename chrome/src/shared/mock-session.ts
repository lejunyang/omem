import type { MockJson, MockVariant } from "./mock-set.ts";
import type { MockSet } from "./mock-sync-types.ts";

// 链接和站点继承只复制选中的标识符。流程记住的请求值和提议正文仅属于当前标签页。
export interface MockChoices {
  scene?: string;
  dimensions: Record<string, string>;
  switches: Record<string, boolean>;
  flows: Record<string, string>;
  overrides: Record<string, string>;
}
export interface MockCombination {
  enabled: boolean;
  setIds: string[];
  selections: Record<string, MockChoices>;
}
export interface MockTabState extends MockCombination {
  origin: string;
  owner: string;
  inherit: boolean;
  sampling: boolean;
  sampleSession: string;
  remembered: Record<string, Record<string, MockJson>>;
  drafts: Record<string, Record<string, MockVariant>>;
  preview: MockSet | null;
  runtime: ProjectMockRuntime | null;
  notice?: string;
}

export const reproductionParam = "__omem_mock";

export function emptyChoices(): MockChoices {
  return { dimensions: {}, switches: {}, flows: {}, overrides: {} };
}

const id = (v: unknown): v is string => typeof v === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(v);
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const ids = (v: unknown): v is string[] => Array.isArray(v) && v.length <= 256 && v.every(id);
const bindings = (v: unknown) => record(v) && Object.entries(v).every(([k, val]) => id(k) && id(val));

function validChoices(v: unknown): v is MockChoices {
  return record(v) && Object.keys(v).every(k => ["scene", "dimensions", "switches", "flows", "overrides"].includes(k)) &&
    (v.scene === undefined || id(v.scene)) && (record(v.switches) && Object.entries(v.switches).every(([k, val]) => id(k) && typeof val === "boolean")) && bindings(v.dimensions) && bindings(v.flows) && bindings(v.overrides);
}

export function reproductionLink(url: string, server: string, combination: MockCombination): string {
  const target = new URL(url);
  const selections = Object.fromEntries(combination.setIds.map(key => [key, Object.hasOwn(combination.selections, key) ? combination.selections[key] : emptyChoices()]));
  const json = JSON.stringify({ v: 1, server, enabled: combination.enabled, setIds: combination.setIds, selections });
  if (json.length > 16384) throw new Error("组合太大，无法放进复现链接");
  target.searchParams.set(reproductionParam, json);
  return target.href;
}

/** 读权限必须由当前连接在线核验。链接只能在当前页面已有的集合里做选择。 */
export function readReproduction(raw: string, server: string | null, available: readonly string[]): MockCombination {
  if (!server || raw.length > 16384) throw new Error("请连接分享者使用的 omem 后重开链接");
  const data: unknown = JSON.parse(raw);
  if (!record(data) || data.v !== 1 || data.server !== server || typeof data.enabled !== "boolean" ||
    !ids(data.setIds) || !data.setIds.length || !record(data.selections) ||
    !data.setIds.every(key => available.includes(key)) ||
    !Object.entries(data.selections).every(([key, choice]) => (data.setIds as string[]).includes(key) && validChoices(choice))) {
    throw new Error("复现组合无效，或当前连接读不到链接里的集");
  }
  return { enabled: data.enabled, setIds: data.setIds, selections: data.selections as Record<string, MockChoices> };
}

export interface ProjectMockRuntime { protocol: string; runtime: string; version: string; enabled: boolean }

/** 页面发来的说明只用于展示，不把 runtime 或 protocol 当作可调用的命令。 */
export function readProjectRuntime(raw: unknown): ProjectMockRuntime | null {
  if (typeof raw !== "string" || raw.length > 2048) return null;
  try {
    const v = JSON.parse(raw);
    if (!record(v) || Object.keys(v).length !== 4 || typeof v.enabled !== "boolean") return null;
    for (const key of ["protocol", "runtime", "version"]) if (typeof v[key] !== "string" || !(v[key] as string).length || (v[key] as string).length > 128) return null;
    return v as unknown as ProjectMockRuntime;
  } catch { return null; }
}
