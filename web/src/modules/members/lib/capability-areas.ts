/**
 * Every permission point in one list, for the role editor and a member's 能做什么: the capabilities of
 * `GET /api/capabilities` and the wider permissions only a role holds (`GET /api/access/roles`), grouped by
 * what they are about. Names and explanations come from the server, so the page, a refusal and the
 * assistant call the same thing the same; only the grouping and the order live here.
 */
export type Capability = {
  key: string; scope: "global" | "space"; name: string; description: string;
  area: string; action: string; presets: string[];
  assignment: "role" | "member-assist"; explicitOnly: boolean;
  /** Any member has it whatever their role lists. */
  everyone?: boolean;
  /** The permissions that bring it along when a role holds them. */
  includedIn?: string[];
};
export type Role = { id: string; name: string; description: string; scope: "global" | "space"; builtin: boolean; permissions: string[] };
/** `GET /api/access/roles`. */
export type RoleBook = {
  roles: Role[]; global: Record<string, string>; space: Record<string, string>;
  hints?: { global: Record<string, string>; space: Record<string, string> };
};
/** A box in the role editor, a row in 能做什么. `perm`: a permission only roles give, by its bare name. */
export type Point = {
  key: string; name: string; description: string; scope: "global" | "space";
  cap?: Capability; perm?: string;
  /** In a global role: holds in every space, joined or not. */
  everywhere?: boolean;
};

/** `keys` in reading order: seeing, then changing, then managing; what is not named (a new module's) follows by its area. */
export const POINT_GROUPS = [
  { id: "knowledge", label: "材料与知识", areas: ["sources", "search", "wiki", "memories", "requirements", "designs"], keys: [
    "space.read", "search.use", "sources.view", "wiki.view", "memories.view", "requirements.view", "designs.view", "wiki.review.view",
    "source.write", "sources.edit", "sources.digest", "sources.levels.edit", "sources.levels.manage", "capture.route", "memory.write", "wiki.write"] },
  { id: "work", label: "工作与事项", areas: ["work", "items", "tracking", "metrics"], keys: [
    "work.view", "items.view", "items.edit", "items.operate", "items.progress.ask", "items.notifications.view", "lark.notifications.edit",
    "items.repairs.view", "items.repairs.edit", "tracking.manage", "metrics.view", "metrics.edit"] },
  { id: "flows", label: "规则与流程", areas: ["rules", "flows", "schedules", "situations"], keys: [
    "rules.view", "rules.edit", "rules.space.view", "rules.space.edit", "rules.own", "rules.own.ai", "rules.delegation.use", "rules.probes.suggest",
    "situations.start", "schedules.run", "flows.view", "flows.operate", "flows.edit", "flows.templates"] },
  { id: "runs", label: "运行与用量", areas: ["runs", "insights"], keys: [
    "runs.operate", "runs.view", "runs.read.all", "insights.team.view", "insights.all.view"] },
  { id: "coding", label: "编码与设计", areas: ["code", "coding", "uidesign"], keys: [
    "code.work.view", "code.review.view", "code.delegate", "coding.repositories", "coding.apply", "coding.commit",
    "coding.push", "coding.branches.edit", "coding.merge", "coding.rewrite"] },
  { id: "studies", label: "研究", areas: ["studies"], keys: [
    "studies.view", "studies.findings.edit", "studies.findings.decide", "studies.directions.edit"] },
  { id: "assistant", label: "助手与对话", areas: ["ask", "conversations", "notifications", "agents", "profiles", "skills", "listen", "media", "improve"], keys: [
    "ask.send", "conversations.view", "notifications.view", "agents.view", "agents.manage", "profiles.changes.view",
    "profiles.proposals.edit", "profiles.proposals.decide", "improve.cases.edit", "media.images.generate"] },
  { id: "outside", label: "飞书与外部", areas: ["lark"], keys: [
    "connector.use", "lark.send", "lark.card", "lark.urgent", "lark.private", "lark.guests.approve", "lark.backfill", "lark.knowledge.suggest", "tools.external", "share.external"] },
  { id: "browser", label: "浏览器", areas: ["browser"], keys: [
    "browser.view", "browser.overview", "browser.read", "browser.act", "browser.fetch", "browser.fetch.write", "browser.replay",
    "browser.login.view", "browser.login.manage", "browser.rules.suggest"] },
  { id: "remote", label: "远程与设备", areas: ["remote", "emulator", "desktop", "peers"], keys: [
    "remote.view", "remote.operate", "remote.browser", "desktop.control", "desktop.recordings.bodies", "remote.devices", "peers.search", "peers.pull"] },
  { id: "members", label: "空间与成员", areas: [], keys: ["spaces.create", "space.manage", "settings.members", "users.manage"] },
  { id: "settings", label: "设置", areas: ["settings"], keys: ["settings.manage"] },
];
export type PointGroup = { id: string; label: string; points: Point[] };

export function groupPoints(points: Point[]): PointGroup[] {
  const bare = (p: Point) => p.perm ?? p.key;
  const named = new Map(POINT_GROUPS.flatMap(g => g.keys.map((k, i) => [k, { id: g.id, at: i }] as const)));
  const homeOf = (p: Point) => named.get(bare(p))?.id ?? POINT_GROUPS.find(g => p.cap && g.areas.includes(p.cap.area.split(".")[0]))?.id ?? "other";
  const at = (p: Point) => named.get(bare(p))?.at ?? 1000;
  return [...POINT_GROUPS, { id: "other", label: "其他" }]
    .map(g => ({ id: g.id, label: g.label, points: points.filter(p => homeOf(p) === g.id).sort((a, b) => at(a) - at(b)) }))
    .filter(g => g.points.length);
}

const capPoint = (cap: Capability): Point => ({ key: cap.key, name: cap.name, description: cap.description, scope: cap.scope, cap });
const permPoint = (book: RoleBook, scope: "global" | "space", perm: string): Point =>
  ({ key: perm, perm, scope, name: book[scope][perm], description: book.hints?.[scope][perm] ?? "" });

/** What a role of this scope can hold, under the names it saves them by. */
export function rolePoints(catalog: Capability[], book: RoleBook, scope: "global" | "space"): Point[] {
  const space = Object.keys(book.space).filter(p => scope === "space" || !book.global[p]).map(p =>
    ({ ...permPoint(book, "space", p), ...(scope === "global" ? { key: `${p}@*`, everywhere: true } : {}) }));
  return [
    ...(scope === "global" ? Object.keys(book.global).map(p => permPoint(book, "global", p)) : []), ...space,
    ...catalog.filter(c => !isAssist(c) && (scope === "global" || c.scope === "space")).map(capPoint),
  ];
}
/** Everything one member may have: the capabilities set one by one, and beside them what only their roles give. */
export const memberPoints = (catalog: Capability[], book: RoleBook): Point[] => [
  ...Object.keys(book.global).map(p => permPoint(book, "global", p)),
  ...Object.keys(book.space).map(p => ({ ...permPoint(book, "space", p), key: `space:${p}` })),
  ...catalog.map(capPoint),
];

/** Why a box of the role editor is ticked without being chosen; "" when it is the editor's to tick. */
export function lockedBy(p: Point, held: readonly string[], book: RoleBook, scope: "global" | "space"): string {
  if (!p.cap) return "";
  if (p.cap.everyone) return "每个成员都有，不用勾。";
  const names = held.map(k => k.replace(/@\*$/, "")).filter(k => p.cap!.includedIn?.includes(k))
    .map(k => (scope === "space" ? book.space[k] : undefined) ?? book.global[k] ?? book.space[k] ?? "管理成员");
  return names.length ? `${[...new Set(names)].map(n => `“${n}”`).join("、")}已经带上了，不用单独勾。` : "";
}
/** The tooltip of a point: what it is, what it brings along, who has it by default. */
export function pointTip(p: Point, points: Point[], builtin: ReadonlySet<string>): string[] {
  const brings = p.perm ? points.filter(x => x.cap?.includedIn?.includes(p.perm!)).map(x => x.name) : [];
  return [
    p.description,
    brings.length ? `自动带上：${brings.join("、")}。` : "",
    p.everywhere ? "对所有空间生效，不用先把他加进空间；别人的个人空间除外。" : "",
    p.cap?.explicitOnly && !p.cap.presets.some(r => r !== "owner" && builtin.has(r)) ? "内置角色都不带这一项，要给谁得单独勾上。" : "",
  ].filter(Boolean);
}
export const builtinIds = (book: RoleBook) => new Set(book.roles.filter(r => r.builtin).map(r => r.id));

/** What a role holds, by group, for its line in 角色对照. */
export function roleHoldings(role: Role, catalog: Capability[], book: RoleBook): PointGroup[] {
  return groupPoints([...rolePoints(catalog, book, role.scope), ...catalog.filter(isAssist).map(capPoint)].filter(p => role.permissions.includes(p.key)));
}

export const assistSwitch = (key: string) => key === "listen.own" ? "listen" : key === "skills.own" ? "skills" : undefined;
export const isAssist = (c: Capability) => c.assignment === "member-assist" || !!assistSwitch(c.key);
export function rolePermissions(permissions: string[], catalog: Capability[], existing: boolean) {
  const assist = new Set(catalog.filter(isAssist).map(c => c.key));
  return permissions.filter(p => p !== "*" && (existing || (!assist.has(p) && !assistSwitch(p))));
}
