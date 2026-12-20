/** 接口与网页共用的纯数据类型；不引入宿主或数据库模块。 */
/** `run`: the run a record belongs to when its link does not say (a notification, a replay); the breakdown reads its dimensions from it. */
export type RecordRef = { id: string; label: string; at: string; link: string; value?: number | string; run?: string };
export type Metric = { key: string; label: string; value: number | null; previous?: number | null; unit?: string; link: string; note?: string; samples?: number;
  /** This number is one cell of a small table of its section (the page lays such numbers out as a table, not as figures). */
  cell?: { table: string; row: string; col: string } };
export type Chart = { title: string; kind: "area" | "line" | "hbar"; labels: string[]; series: { name: string; values: number[] }[]; stack?: boolean; unit?: string; points?: Metric[] };
export type Section = {
  id: string; title: string; description: string; empty?: string; error?: string; off?: string; metrics: Metric[]; charts: Chart[]; notes: string[];
  /** The models that swept this period's answers (most answers first): reply outcomes of two periods compare only under the same ones. */
  judges?: string[];
  /** 后台任务按入口统计最近七天的处理结论，空值单列。 */
  verdicts7d?: Record<"rule" | "watch" | "situation" | "mention", {
    quiet: number; notify: number; answered: number; owner: number; escalate: number; unclassified: number;
  }>;
  claims7d?: number;
  handoffs7d?: number;
  ladderToday?: Record<"quick" | "deep", { used: number; limit: number | null }>;
};
/** One record in a number's breakdown: who started it, how long it took and how it ended, when it is a run (or belongs to one). */
export type BreakdownRecord = RecordRef & { by?: string; seconds?: number; result?: string };
/** A way to split a number's records (scene, agent, space, model, who, conversation, how it ended): the largest groups first. */
export type BreakdownDim = { key: string; label: string; rows: { value: string; label: string; count: number }[]; more: number };
/** A number taken apart (GET /api/insights/breakdown): its course by day, its records split several ways, and the records themselves. */
export type Breakdown = {
  key: string; label: string; value: number | null; unit?: string; note?: string; previous?: number | null; from: string; to: string;
  /** Records counted before the picks, and after them (the list and the splits follow the picks). */
  all: number; total: number;
  /** Records per day of the period; null when the records carry no date in it. */
  daily: { labels: string[]; values: number[] } | null;
  dims: BreakdownDim[];
  picks: { dim: string; value: string; label: string }[];
  records: BreakdownRecord[];
};
/** A choice in a filter: what the URL carries, what a person reads, and a short hint beside it. */
export type FilterChoice = { value: string; label: string; hint?: string };
/**
 * A filter of one section only (`<section>.<key>` in the URL and in the request): the token section's
 * split and part, the knowledge section's kind. The first choice is the default.
 */
export type SectionFilter = { key: string; label: string; choices: FilterChoice[]; kind?: "select" | "segmented" };
/** A section as the page lists it before anything is counted: its place, its words and its own filters. */
export type SectionInfo = {
  id: string; title: string; description: string; group: string; filters?: SectionFilter[];
  /** Shown as one line while it has nothing (研究, 流程: most libraries never use them). */
  optional?: boolean;
  /** The module that contributes it is switched off: the page says so and asks for nothing. */
  off?: string;
};
/** A model as the filter offers it: its key in the URL, the name a person knows, and the backends it ran on. */
export type ModelChoice = FilterChoice & { backends: string[] };
export type ReportOptions = {
  spaces: string[]; people: string[]; peopleNames?: Record<string, string>; profiles: string[];
  /** Model keys (kept for older readers); the page reads `modelChoices`, never these, as names. */
  models: string[];
  bots: string[]; chats: string[];
  backends?: FilterChoice[]; modelChoices?: ModelChoice[]; origins?: FilterChoice[];
};
export type Report = {
  from: string; to: string; timezone: string; owner: boolean; scenes: readonly string[]; sceneTable: Record<string, string>;
  sections: Section[]; options: ReportOptions; generatedAt: string;
};
/**
 * What the data page reads first (GET /api/insights/overview): the sections in their order and groups,
 * the key numbers, and the choices of the shared filters. The sections themselves come one batch at a time.
 */
export type Overview = Omit<Report, "sections"> & { groups: { id: string; title: string }[]; index: SectionInfo[]; keys: Metric[] };
