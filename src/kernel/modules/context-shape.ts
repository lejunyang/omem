/** Public declarations can be shared with a client without loading the application or any reader. */
/** Public field ids are independent of storage column names and display labels. */
export type ObjectField = {
  id: string;
  label: string;
  type: "text" | "number" | "date" | "reference" | "boolean";
  many?: boolean;
  /** Restricted to one authorized person in a private view, even when the object itself is shared. */
  personal?: boolean;
  unit?: string;
  /** A typed edge. The target is read again with the same audience. */
  target?: string;
  compare?: readonly ("eq" | "range" | "contains")[];
  change: "read" | "source" | "propose" | "confirm";
};
export type ObjectDeclaration = {
  tool: string;
  ref: string;
  fields: readonly ObjectField[];
  /** Identifiers in addition to an exact reference. */
  byName?: boolean;
  key?: string;
  history: boolean;
  changes: "revision" | "none";
};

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
