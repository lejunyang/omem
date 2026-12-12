import type { App } from "../../core/app.ts";

/** 种类由提供方声明，内核不维护具体种类名单。 */
export type ContextId = string;
export type ContextScope = "personal" | "space" | "library";
export type Budget = { unit: "chars" | "items"; max: number; setting?: string };

export type Condition = {
  /** 行内 AND，行间 OR，沿用 !。 */
  when?: readonly (readonly string[])[];
  /** 行内 OR，行间 AND。 */
  tools?: readonly (readonly string[])[];
  needs?: "local" | "tools";
  /** 提供方绑定的条件 ID。 */
  predicate?: string;
};

export type Injection = {
  id: string;
  slot: "environment" | "task" | "cold" | "turn";
  order: number;
  condition?: Condition;
  budgets?: readonly Budget[];
  /** 共享总预算的组合，截断算法由提供方保留。 */
  group?: string;
};

export type ContextDeclaration = {
  id: ContextId;
  label: string;
  switchable: boolean;
  /** 支持的存储归属，不授予访问权限。 */
  scopes: readonly ContextScope[];
  storage: { tables?: readonly string[]; files?: readonly string[] };
  read: { tools?: readonly string[]; search: boolean; injections: readonly Injection[] };
  write: { tools: readonly string[]; check?: string; review?: string };
  /** 实现的定位名，登记表不按名字调用实现。 */
  origin: { refs: readonly string[]; reader: string };
  version: readonly ("latest" | "append" | "git" | "supersede" | "timeline")[];
  maintenance: readonly string[];
  promotion: readonly { from: ContextScope; to: ContextScope }[];
  /** 真实的种类硬依赖，不包含可选输入。 */
  requires?: readonly ContextId[];
};

export type ConsumerDeclaration = {
  id: string;
  roles: readonly string[];
  runs: readonly string[];
  reads: readonly { kind: ContextId; required: boolean }[];
  writes: readonly { kind: ContextId; required: boolean }[];
};

export type ContextContribution = {
  context?: readonly ContextDeclaration[];
  consumers?: readonly ConsumerDeclaration[];
};

export type InjectionInput = {
  app: App;
  runId: string | null;
  beneficiary: string;
  spaceId: string;
  readable: readonly string[] | null;
  tools: ReadonlySet<string>;
  scene: readonly string[];
  task?: string;
};

/** environment / cold 槽的同步实现。 */
export type SyncInjectionPort = {
  render(input: InjectionInput): string;
};

/** task / turn 槽允许异步取数，也接受同步实现。 */
export type AsyncInjectionPort = {
  render(input: InjectionInput): string | Promise<string>;
};

export type InjectionPort = SyncInjectionPort | AsyncInjectionPort;
export type InjectionPredicate = (input: InjectionInput) => boolean;
