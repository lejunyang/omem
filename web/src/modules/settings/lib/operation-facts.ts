/**
 * 设置 → 安全 → 操作认定 (`GET` / `PUT /api/security/operation-facts`, src/kernel/agent/commands/operation-facts.ts): a
 * credential plugin names each protected command call with a stable operation key; the owner decides once
 * whether that kind of call only reads or changes things. Pure: the card hands over what the server said.
 */
export type OperationEffect = "read" | "write";
export type FactStatus = "pending" | OperationEffect;
export type OperationFact = {
  plugin: string;
  op: string;
  /** null: the plugin did not know and the owner has not decided (or took the decision back). */
  effect: OperationEffect | null;
  label: string | null;
  why: string | null;
  /** Where the owner decided: on an approval card, or here. null: never decided. */
  source: "card" | "settings" | null;
  by?: string | null;
  ask_id?: string | null;
  run_id?: string | null;
  /** How often the plugin described a call of this kind (counted at most once a minute). */
  seen: number;
  last_seen_at: string | null;
  /** How often a "read" decision let a call through without a card. */
  hits: number;
  last_hit_at: string | null;
  created_at: string;
  updated_at: string;
};

export const STATUS_LABEL: Record<FactStatus, string> = { pending: "待认定", read: "只读", write: "写操作" };
const ORDER: Record<FactStatus, number> = { pending: 0, read: 1, write: 2 };

export const factStatus = (f: Pick<OperationFact, "effect">): FactStatus => f.effect ?? "pending";
export const factKey = (f: Pick<OperationFact, "plugin" | "op">) => `${f.plugin}\u0000${f.op}`;

const WRITE_VERB = /(?:^|[^a-z0-9])(create|update|delete|send|remove|insert|write|modify|patch|publish|submit|deploy)(?=$|[^a-z0-9])/i;
/**
 * The common write verb in an operation key, if any, matched the way the server warns after a card
 * (operation-facts.ts `answerOperationFact`): as a word, with camelCase split (`chatSend` → `chat Send`).
 */
export function writeVerb(op: string): string | null {
  return op.replace(/([a-z0-9])([A-Z])/g, "$1 $2").match(WRITE_VERB)?.[1]?.toLowerCase() ?? null;
}

/** Pending first (they wait for the owner), then read, then write; inside each, the most recently seen first. */
export function sortFacts<T extends OperationFact>(list: readonly T[]): T[] {
  const when = (f: OperationFact) => f.last_seen_at ?? f.updated_at ?? "";
  return [...list].sort((a, b) => ORDER[factStatus(a)] - ORDER[factStatus(b)] || when(b).localeCompare(when(a)) || a.op.localeCompare(b.op));
}

export function countFacts(list: readonly OperationFact[]): Record<FactStatus | "all", number> {
  const out = { all: list.length, pending: 0, read: 0, write: 0 };
  for (const f of list) out[factStatus(f)]++;
  return out;
}

/** Status ("all" or one), plugin ("" for all) and a search over the label, the key and the plugin's reason. */
export function filterFacts<T extends OperationFact>(list: readonly T[], f: { status: FactStatus | "all"; plugin: string; query: string }): T[] {
  const q = f.query.trim().toLowerCase();
  return list.filter((x) => (f.status === "all" || factStatus(x) === f.status) && (!f.plugin || x.plugin === f.plugin)
    && (!q || [x.op, x.label ?? "", x.why ?? ""].some((s) => s.toLowerCase().includes(q))));
}

/**
 * A plugin key (`<plugin id>:<login id>`) by the plugin's name where the page knows it; the login id is
 * added only when the same plugin has several among the facts.
 */
export function pluginLabel(key: string, names: Record<string, string>, keys: readonly string[] = []): string {
  const [id, login] = key.split(":");
  const name = names[id ?? ""];
  if (!name) return key;
  const several = new Set(keys.filter((k) => k.startsWith(`${id}:`))).size > 1;
  return several && login ? `${name} · ${login}` : name;
}

/** Who decided and how, in the owner's words. */
export function decidedText(f: Pick<OperationFact, "effect" | "source">): string {
  if (f.effect === null) return f.source ? "你撤销过认定，插件说不准" : "插件说不准，等你认定";
  return f.source === "card" ? "你在审批卡片上认定" : f.source === "settings" ? "你在这里认定" : "已认定";
}

/** How much it was used: how often the plugin met it, and for a read decision how often that saved a card. */
export function usageText(f: Pick<OperationFact, "effect" | "seen" | "hits">): string {
  const parts = [f.seen ? `见过 ${f.seen} 次` : "还没见过"];
  if (f.effect === "read") parts.push(f.hits ? `按只读直接跑了 ${f.hits} 次` : "还没按只读跑过");
  return parts.join(" · ");
}

/** The two actions a row offers: the two states it is not in (a pending one cannot be taken back). */
export function factActions(f: Pick<OperationFact, "effect">): { effect: OperationEffect | null; label: string }[] {
  const all = [
    { effect: "read" as const, label: "认定为只读" },
    { effect: "write" as const, label: "认定为写操作" },
    { effect: null, label: "撤销认定" },
  ];
  return all.filter((a) => a.effect !== f.effect);
}

/** The confirmation before calling an operation read-only whose key has a write verb; null: no need to ask. */
export function readWarning(f: Pick<OperationFact, "op" | "label">): { title: string; message: string } | null {
  const verb = writeVerb(f.op);
  if (!verb) return null;
  return {
    title: "认定为只读？",
    message: `操作键 ${f.op} 里有常见的写操作动词 ${verb}。认定为只读后，这类调用不再发卡片问你，也会按只读的规矩借给同事。确定它只读吗？`,
  };
}
