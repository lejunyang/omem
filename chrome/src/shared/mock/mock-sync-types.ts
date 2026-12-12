import { mockContentSchema, type MockContent } from "./mock-set.ts";

export interface MockSnapshot {
  name: string;
  sites: Array<{ host: string; pathPrefix?: string }>;
  repo: string | null;
  content: MockContent;
}

export interface MockSetSummary extends Omit<MockSnapshot, "content"> {
  id: string;
  /** 只在本机保存的集没有所属空间。 */
  space: string | null;
  revision: number;
  scenes: Array<{ id: string; label: string }>;
}

export interface MockSet extends MockSetSummary {
  content: MockContent;
  /** 宿主刚确认写入时只有版本号，再取详情可读到更新人和时间。 */
  updatedBy?: string;
  updatedAt?: string;
}

export function mockSetDetail(data: MockSnapshot, saved: Pick<MockSetSummary, "id" | "space" | "revision">): MockSet {
  return { ...data, ...saved, ...(saved.space === null ? { updatedBy: "local", updatedAt: new Date().toISOString() } : {}),
    scenes: data.content.scenes.map(({ id, label }) => ({ id, label })) };
}

export function summaryOf({ content, updatedBy, updatedAt, ...summary }: MockSet): MockSetSummary {
  return summary;
}

export interface MockRevision {
  revision: number;
  note: string;
  updatedBy: string;
  updatedAt: string;
}

export interface MockProposal {
  id: string;
  setId: string;
  baseRevision: number;
  status: "pending" | "accepted" | "rejected";
  runId: string | null;
  /** 提议属于哪一段 Mock 对话（assist 返回的 conversationId）；没有对话来源（外部 Agent 直接交的）时为 null */
  conversationId: string | null;
  createdAt: string;
}

export interface MockProposalPreview extends MockProposal {
  space: string;
  changes: Array<{ kind: string; reason: string; from: NonNullable<MockContent["interfaces"][number]["from"]>; [key: string]: unknown }>;
  result: MockSnapshot;
}

export type MockDecision = Pick<MockProposal, "id" | "setId" | "runId" | "conversationId"> & {
  status: "accepted" | "rejected"; space: string; revision?: number;
};

export interface MockLocation {
  space: string;
  repo: string | null;
  host: string;
  source: "settings" | "mock";
  pathPrefix?: string;
  environment?: "dev" | "staging" | "prod";
}

/** omem 当前 Mock 对话的只读接口；本地集传 assist 返回的 conversationId。 */
export interface MockConversation {
  conversationId: string | null;
  messages: Array<{ role: "user" | "assistant"; text: string; at: string; runId?: string }>;
  proposals: MockProposal[];
}

export interface MockAssistInput {
  text: string;
  pageUrl: string;
  pageTitle?: string;
  sceneId?: string;
  setId?: string;
  space?: string;
  /** true：这个人对这个集另起一段新对话（之后不带 fresh 的接着新的）；旧对话留在 omem 里 */
  fresh?: boolean;
  /** 扩展登记的浏览器 id；只指定浏览器时由助手选择标签页 */
  browser?: string;
  samples: Array<{ method: string; url: string; status: number | null; contentType: string;
    requestBody?: string; responseBody?: string; truncated?: boolean }>;
  clues?: { scripts?: string[]; apiPaths?: string[] };
}

/** 只发送宿主接受的可编辑字段。调用方可以直接传上次读取的整份集。 */
export function snapshotOf({ name, sites, repo, content }: MockSnapshot): MockSnapshot {
  // Vue 编辑器可以传响应式草稿。请求和 IndexedDB 共用提交瞬间的 JSON 快照。
  return { name, sites: sites.map(site => ({ ...site })), repo, content: mockContentSchema.parse(content) };
}

/** 复用宿主的站点语义：通配符跳过裸域，路径只在分段边界匹配。 */
export function matchesPage(set: MockSetSummary, url: URL) {
  return set.sites.some(({ host, pathPrefix = "/" }) => {
    const pattern = host.toLowerCase();
    const hostMatches = pattern.startsWith("*.") ? url.hostname.endsWith(pattern.slice(1)) : url.hostname === pattern;
    return hostMatches && (pathPrefix === "/" || url.pathname === pathPrefix || url.pathname.startsWith(pathPrefix.replace(/\/+$/, "") + "/"));
  });
}
