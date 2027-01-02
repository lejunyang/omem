export type PlanPage = {
  slug: string; title: string; kind: string; question: string; outline: string; section?: string; sectionName?: string; domain?: string;
  who?: string; asks?: string[]; existing: boolean; scheduled: boolean; reason?: string;
  references?: { id: string; path: string; from?: number; to?: number }[];
};
export type Domain = {
  name: string; aliases: string[]; scope: string; owner?: string; branches: string[]; branchTitles: string[];
  next: string; status: "sampled" | "deferred" | "excluded";
};
export type Preview = {
  id: string; status: string; createdAt: string; focus: string; revision: string; error?: string; canWrite: boolean; reason?: string;
  hidden?: number; pages: PlanPage[]; reuse: { topic: string; page: string; reason: string }[];
  skipped: { topic: string; to: string; reason: string; page?: string }[]; domains: Domain[];
};
export type PlanSpace = { id: string; name: string; description: string; relation: "child" | "related" | "parent" };
export type Planning = { plan: Preview | null; spaces: PlanSpace[] };
export type BranchChoice = { under: string; title: string };
export type Coverage = { total: number; opened: number; unread: number; changed: number; cited: number };
export type Branches = Coverage & {
  sourceSpace: string; under?: string; after?: string;
  branches: (BranchChoice & Coverage & { hasChildren: boolean; samples: string[] })[];
};
export const maxBranches = 12, maxWrites = 100;
export const pendingPlan = (p?: Preview | null) => p?.status === "queued" || p?.status === "running";
export const available = (page: PlanPage) => !page.reason && !page.scheduled;
export function selectedPages(plan: Preview, selected: string[]) {
  if (plan.status !== "done" || !plan.canWrite || !plan.revision) return [];
  const wanted = new Set(selected);
  return plan.pages.filter(p => wanted.has(p.slug) && available(p)).map(p => p.slug);
}
export function scopeFor(domain: Domain) {
  const branches = domain.branches.map((under, i) => ({ under, title: domain.branchTitles?.[i] || domain.name + " · 分支 " + (i + 1) }));
  const focus = [`继续调查「${domain.name}」。`, domain.scope, domain.next].filter(Boolean).join("\n");
  return { branches, focus };
}

/** 只接受已知格式的站内页址，不能把材料里的地址当成网页链接。 */
export function topicPage(raw: string, space: string, crossSpace: boolean) {
  const parts = crossSpace ? raw.split(":") : [space, raw];
  if (parts.length !== 2 || parts[0] === "." || parts[0] === ".." || !/^[\p{L}\p{N}_.-]+$/u.test(parts[0])) return;
  const slug = parts[1].replace(/\.md$/, "");
  if (!/^[\p{L}\p{N}][\p{L}\p{N}._/-]*$/u.test(slug) || slug.split("/").some(part => !part || part === "." || part === "..")) return;
  return { space: parts[0], slug };
}
