import type { z } from "zod";

/**
 * What an agent gets back when a tool's arguments are wrong. A misspelt name (`from_line` for `from`,
 * `conversation_id` for `conversation`) used to be dropped without a word: the call then read a whole
 * file, or failed on the missing name with zod's English. A name that can only mean one the tool has is
 * taken as that one and the call goes on (`renamed`): sending it back cost a turn for nothing, about a
 * hundred times a day. The others are told, with the one they probably meant; zod's default messages are
 * said in Chinese with the limit that was crossed.
 */

type Shape = Record<string, unknown>;

/** The tool's argument names, or null when it takes any (no object schema, or a catch-all). */
export function argNames(schema: z.ZodType): string[] | null {
  const s = schema as unknown as { shape?: Shape; in?: { shape?: Shape; _zod?: { def?: { catchall?: unknown } } }; _zod?: { def?: { catchall?: unknown } } };
  const object = s.shape ? s : s.in?.shape ? s.in : null;
  if (!object?.shape || object._zod?.def?.catchall) return null;
  return Object.keys(object.shape);
}

const norm = (k: string) => k.toLowerCase().replace(/[_-]/g, "").replace(/(ids?|lines?|no|number)$/, "");

function distance(a: string, b: string) {
  const d = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = d[0];
    d[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cur = d[j];
      d[j] = Math.min(d[j] + 1, d[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = cur;
    }
  }
  return d[b.length];
}

type Guess = { name: string; /** The same word (`item` for `item_id`), not just a near spelling. */ same: boolean };

function guess(unknown: string, names: string[]): Guess | null {
  const u = norm(unknown);
  // A bare `id` is the one `…_id` the tool has.
  if (!u) {
    const ids = names.filter((n) => /_id$/.test(n));
    return ids.length === 1 ? { name: ids[0], same: true } : null;
  }
  const scored = names.map((n) => {
    const k = norm(n);
    // Close spelling counts only for longer names: `note` is two letters from `mode` and means another thing.
    const shorter = Math.min(k.length, u.length);
    const score = k === u ? 0 : k.length >= 3 && u.length >= 3 && (k.includes(u) || u.includes(k)) ? 1 : shorter >= 4 && distance(k, u) <= (shorter >= 7 ? 2 : 1) ? 2 : 9;
    return { n, score };
  }).filter((x) => x.score < 9).sort((a, b) => a.score - b.score);
  return scored.length && (scored.length === 1 || scored[0].score < scored[1].score) ? { name: scored[0].n, same: scored[0].score === 0 } : null;
}

/** The known name an unknown one most likely meant, if any. */
export const meant = (unknown: string, names: string[]): string | null => guess(unknown, names)?.name ?? null;

export type ArgCheck = { unknown: string[]; guesses: Record<string, string>; names: string[] };

/** A tool's arguments, with the other names models call one by (Tool.also). */
export type ArgTool = { schema: z.ZodType; also?: Record<string, string> };

/**
 * The call's arguments under the tool's own names, with what was renamed. Taken: a name the tool lists,
 * the same word; a near spelling only when the tool just looks something up (`reads`), where a wrong
 * guess costs nothing.
 */
export function settleArgs(tool: ArgTool, args: unknown, reads = false): { args: unknown; renamed: Record<string, string>; left: ArgCheck | null } {
  const names = argNames(tool.schema);
  if (!names || !args || typeof args !== "object" || Array.isArray(args)) return { args, renamed: {}, left: null };
  const out: Record<string, unknown> = { ...args }, renamed: Record<string, string> = {}, guesses: Record<string, string> = {}, unknown: string[] = [];
  for (const k of Object.keys(args).filter((k) => !names.includes(k))) {
    const listed = tool.also?.[k], g = listed ? { name: listed, same: true } : guess(k, names);
    if (g && !(g.name in out) && (g.same || reads)) {
      out[g.name] = out[k];
      delete out[k];
      renamed[k] = g.name;
      continue;
    }
    unknown.push(k);
    if (g && !(g.name in out)) guesses[k] = g.name;
  }
  return { args: out, renamed, left: unknown.length ? { unknown, guesses, names } : null };
}

/** Said after the result of a call whose names were taken for others, so the next one is written right. */
export const renamedText = (renamed: Record<string, string>) =>
  Object.keys(renamed).length ? `（${Object.entries(renamed).map(([k, n]) => `参数 ${k} 按 ${n} 理解了`).join("，")}；下次直接写 ${[...new Set(Object.values(renamed))].join("、")}。）` : "";

/** One line about the names the tool does not know: which, what was meant, and what it takes. */
export function argNamesText(tool: string, c: ArgCheck) {
  const which = c.unknown.map((k) => (c.guesses[k] ? `${k}（应为 ${c.guesses[k]}）` : k)).join("、");
  return `${tool} 没有参数 ${which}。它的参数：${c.names.join("、") || "无"}`;
}

/** From this limit on a field takes prose; below it, a label or a name. */
const PROSE = 200;
const SLACK = 1.5;
/** Words: an address, a path or an id has neither a space nor Chinese in it, and one over its limit is a mistake. */
const WORDS = /[\s\u3000-\u9fff\uff00-\uffef]/;

/**
 * The arguments by the tool's schema, with prose up to half over its limit taken as it is. An agent writes up to the
 * limit it is told and cannot count: of the texts sent back for their length most were a tenth over, and each came again
 * whole. The limit told stays the same, and so do those of short fields and of what is not in words.
 */
export function parseArgs<S extends z.ZodType>(schema: S, args: unknown): z.ZodSafeParseResult<z.output<S>> {
  const parsed = schema.safeParse(args);
  if (parsed.success) return parsed;
  const at = (o: unknown, path: PropertyKey[]) => path.reduce<unknown>((x, k) => (x as Record<PropertyKey, unknown> | undefined)?.[k], o);
  const put = (o: unknown, path: PropertyKey[], text: string) => { (at(o, path.slice(0, -1)) as Record<PropertyKey, unknown>)[path.at(-1)!] = text; };
  const over = parsed.error.issues.map((i) => {
    const max = i.code === "too_big" && i.origin === "string" ? Number(i.maximum) : 0, text = at(args, i.path);
    return i.path.length && max >= PROSE && typeof text === "string" && text.trim().length <= max * SLACK && WORDS.test(text.trim()) ? { path: i.path, max, text: text.trim() } : null;
  });
  if (over.some((x) => !x)) return parsed;
  // Everything else is checked with them cut to size, then they go back in whole.
  const cut = structuredClone(args);
  for (const x of over) put(cut, x!.path, x!.text.slice(0, x!.max));
  const again = schema.safeParse(cut);
  if (!again.success || over.some((x) => typeof at(again.data, x!.path) !== "string")) return parsed;
  for (const x of over) put(again.data, x!.path, x!.text);
  return again;
}

/** A union only says that nothing fit: what is wrong is in the branch that got past its outside. */
function closest(i: z.core.$ZodIssue): z.core.$ZodIssue[] {
  const near = i.code === "invalid_union" ? i.errors.find((b) => b.some((x) => x.path.length || x.code === "unrecognized_keys")) : undefined;
  return near ? near.flatMap((x) => closest({ ...x, path: [...i.path, ...x.path] })) : [i];
}

const TYPES: Record<string, string> = { number: "数字", int: "整数", string: "文字", boolean: " true 或 false", array: "一个列表", object: "一组名字和值", record: "一组名字和值" };

/** zod's issues in Chinese where zod's own wording was left (a tool's own message stays as written). */
export function issuesText(issues: z.core.$ZodIssue[]) {
  return issues.flatMap(closest).map((i) => {
    const at = i.path.join(".") || "参数";
    const own = !/^(Invalid input|Invalid key|Too big|Too small|Invalid option|Unrecognized key)/.test(i.message);
    if (own) return `${at}: ${i.message}`;
    const x = i as z.core.$ZodIssue & { origin?: string; maximum?: number | bigint; minimum?: number | bigint; expected?: string; values?: unknown[] };
    // The value itself is not in the issue, only what it was.
    if (i.code === "invalid_type" && i.message.endsWith("received undefined")) return `缺少必填参数 ${at}`;
    if (i.code === "invalid_type") return `${at} 的类型不对：要${TYPES[x.expected ?? ""] ?? ` ${x.expected}`}`;
    if (i.code === "too_big" && x.origin === "string") return `${at} 太长：最多 ${x.maximum} 个字，请缩短后重交`;
    if (i.code === "too_big" && x.origin === "array") return `${at} 太多：最多 ${x.maximum} 项`;
    if (i.code === "too_big") return `${at} 太大：最大 ${x.maximum}`;
    if (i.code === "too_small" && x.origin === "string") return Number(x.minimum) <= 1 ? `${at} 不能为空` : `${at} 太短：至少 ${x.minimum} 个字`;
    if (i.code === "too_small" && x.origin === "array") return `${at} 至少要 ${x.minimum} 项`;
    if (i.code === "too_small") return `${at} 太小：最小 ${x.minimum}`;
    if (i.code === "invalid_value" && x.values) return `${at} 只能是 ${x.values.map((v) => JSON.stringify(v)).join(" / ")}`;
    if (i.code === "invalid_key") {
      const names = i.issues.flatMap((n) => (n.code === "invalid_value" ? n.values : []));
      return `${i.path.slice(0, -1).join(".") || "参数"} 里没有 ${String(i.path.at(-1))} 这一项${names.length ? `，只能是 ${names.join(" / ")}` : ""}`;
    }
    if (i.code === "unrecognized_keys") return `${at} 不认识 ${i.keys.join("、")}`;
    return `${at}: ${i.message}`;
  }).join("; ");
}
