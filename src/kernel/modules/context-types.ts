import type { ObjectDeclaration } from "./context-objects.ts";
import type { App } from "../../core/app.ts";

/** 种类由提供方声明，内核不维护具体种类名单。 */
export type ContextId = string;
export type ContextScope = "personal" | "space" | "library";
export type Slot = "environment" | "task" | "cold" | "turn";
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
  /** 给人看的名字，和种类的名字不是一回事时才写。 */
  label?: string;
  /** 非空且不重复，一个逻辑 ID 只声明一次。 */
  slots: readonly Slot[];
  /** 每槽的 payload 名，键恰好覆盖 slots。 */
  inputs: Readonly<Partial<Record<Slot, string>>>;
  order: number;
  condition?: Condition;
  /** 宿主随任务附上全文的技能，常驻目录和相近技能不再重复推荐。 */
  taskSkill?: string | readonly { name: string; condition: Condition }[];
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
  storage: {
    /** 本种类独占的表；和父种类共用的表写进 subsetOf。 */
    tables?: readonly string[];
    files?: readonly string[];
    /**
     * 子类：本种类是父种类共用表里的一部分行。where 是区分子类的 SQL 片段（列名和取值，对着代码核实过）；
     * 核不实的不写 where，访问共用表时只算父种类。只供静态守卫和之后的分类端口参考，不授予访问权限。
     */
    subsetOf?: readonly { kind: ContextId; tables: readonly string[]; where?: readonly string[] }[];
  };
  /** Optional, structured read through an existing provider. */
  object?: ObjectDeclaration;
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
  /** 这个消费者的实现文件，相对它所在的模块目录（`src/<层>/<目录>/`，声明放在子目录里也一样）；同目录有几个消费者时用来定位读写归谁。 */
  files?: readonly string[];
};

export type ContextContribution = {
  context?: readonly ContextDeclaration[];
  consumers?: readonly ConsumerDeclaration[];
};

export type InjectionInput<S extends Slot = Slot> = {
  slot: S;
  app: App;
  runId: string | null;
  beneficiary: string;
  spaceId: string;
  readable: readonly string[] | null;
  tools: ReadonlySet<string>;
  scene: readonly string[];
  task?: string;
};

/** 专有输入由提供方扩展；environment / cold 强制同步。 */
export type InjectionPort<I extends InjectionInput = InjectionInput> = {
  mode: I["slot"] extends "environment" | "cold" ? "sync" : "sync" | "async";
  render: (input: I) => string | Promise<string>;
  /**
   * 渲染出来的每一条是什么（`mem:<id>`、`skill:<名>` 这类），从选好的输入或渲染出的文字里认，不再查一次；公共出口据此记条数和后来用没用上
   * （base/diagnostics/injection-uses.ts）。分不出一条条的整段不写；不算知识的（怎么写回答）给空的。
   */
  refs?: (input: I, text: string) => readonly string[] | undefined;
  /** 有条数、没有各自标识的，只给条数。 */
  renderedItems?: (input: I) => number | undefined;
};

export type InjectionPredicate<I extends InjectionInput = InjectionInput> = (input: I) => boolean | Promise<boolean>;
