export type Param = { name: string; mode: "fixed" | "integer" | "identifier"; value: string };
export type Endpoint = { origin: string; path: string; params: Param[]; step?: number };
export type Share = { members: string[]; chat: string; audience: "private" | "group"; mode: "auto" | "confirm"; days: number; limit: number };
export type Grant = Share & { id: string; since: number; paused: boolean; expires: number };
export type Query = {
  id: string; name: string; request: Endpoint & {
    browserId: string; managed?: { profile: string; probe: string; field: string };
    filter?: { array: string; key: string; equals: string };
  };
  identity: { name: string; label: string }; fields: { path: string }[]; grants: Grant[];
};
type Choice = { id: string; name: string };
export type Catalog = {
  manage: boolean; lending: "off" | "confirm" | "auto";
  profiles?: string[]; members: Choice[]; groups: Choice[]; browsers: { name: string; browserId: string; sites: string[] }[];
  recordings: { id: string; goal: string; createdAt: string; skill?: string }[];
  queries: Query[]; available: { id: string; name: string; fields: string[]; chat: string; expires: number; audience: string }[];
  records: { name: string; actor: string; chat: string; action: string; runId: string; at: string }[];
};
export type Trial = { token: string; profile: string; label: string; fields: { path: string; value: unknown }[] };
export const newShare = (): Share => ({ members: [], chat: "", audience: "group", mode: "confirm", days: 30, limit: 20 });
export const choices = (items: Choice[]) => items.map(({ id, name }) => ({ value: id, label: name, hint: id }));
export const lookup = (items: Choice[], id: string) => items.find(i => i.id === id)?.name || id;
export const delivery = (audience: string) => audience === "private" ? "仅通知提问人" : "在原群分析回答";
export const deliveryHint = (audience: Share["audience"]) => audience === "private"
  ? "结果只进提问人的个人通知，助手看不到结果，无法据此分析。"
  : "助手用你勾选的字段处理本次提问，群成员都能看到回答。";
export const validShare = (s: Share) => s.members.length && s.chat && s.days >= 1 && s.days <= 365 && s.limit >= 1 && s.limit <= 100;
