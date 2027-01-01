import { HttpError } from "../../core/util.ts";

export const definitionKey = (name: string) =>
  name.normalize("NFKC").toLowerCase().replace(/[`'"“”‘’「」《》]/g, "").replace(/\s+/g, "");

/** Non-table definitions keep their previous name matching rules. */
export function objectKey(name: string) {
  const s = definitionKey(name).replace(/\.md$/, ""), last = s.slice(s.lastIndexOf(".") + 1);
  return /^\d/.test(last) ? s : last;
}
const token = String.raw`[\p{L}\p{N}_$-]+`;
const qualified = new RegExp(`^(?:${token}\\.)+[\\p{L}_$][\\p{L}\\p{N}_$-]*$`, "u");
export const tableName = (s: string) => {
  const key = definitionKey(s);
  if (/\s/.test(s.trim().replace(/\s*\.\s*/g, "."))) return null;
  return qualified.test(key) ? key : null;
};
export type Table = { name: string | null; spellings: string[]; multiple: boolean };
export type Subject = { kind: string; object: string; aliases: string[]; table?: Table };
export type IndexEntry = Subject & { id: string; path: string; spaceId: string; keys: string[] };

const filename = (path: string) => path.split("/").pop()!.replace(/\.md$/i, "");
const unique = (names: string[]) => [...new Set(names.filter(Boolean))];

/** Only a declared name, heading or path can identify the table. An alias is never such a declaration. */
export function tableOf(path: string, kind: string, title: string, declared: string): Table | undefined {
  const file = filename(path);
  // Qualifiers describe the grain or source. Keep the declaration separate from the name.
  const label = kind.normalize("NFKC").trim().replace(/。$/, "").replace(/\s*\([^()]*\)$/, "").trim();
  const ordinary = /^(?:数据表|表|事实表|明细表|汇总表|维度表|维表|table)$/i;
  // Older definitions also put the storage type before “表”. A dotted interface or report is not
  // a table, even when the file shares its exact name.
  const specific = /^(?:[a-z][a-z\d_-]*\s+)?(?:数据库表|库表|业务表|映射表|离线表|宽表|数据表|明细表|表)$/i.test(label);
  const qualifiedTitle = tableName(title);
  // 旧稿有“表 / 日快照”一类写法。只在标题和文件名同时给出同一完整表名时采信，保留声明冲突检查。
  const [base, detail, ...rest] = label.split(/\s*\/\s*/);
  const qualifiedKind = detail && !rest.length && ordinary.test(base) && qualifiedTitle && qualifiedTitle === tableName(file);
  const isTable = ordinary.test(label) || qualifiedKind || specific && (tableName(declared) || qualifiedTitle || tableName(file));
  if (!isTable && (kind || !declared && (!qualifiedTitle || qualifiedTitle !== tableName(file)))) return;
  const declaredNames = declared.split(/[、,，;；/\n]/).map(s => s.trim()).filter(Boolean);
  const titles = title.split(/[、,，;；/]/);
  const names = unique([...declaredNames, ...titles, file].map(t => tableName(t) ?? ""));
  const multiple = names.length > 1 || declaredNames.length > 1;
  return { name: !multiple && names.length === 1 && (!declared || tableName(declared)) ? names[0] : null,
    spellings: names, multiple };
}

export function keysFor(d: Subject, path: string) {
  const names = [d.object, filename(path), ...d.aliases];
  if (!d.table) return unique(names.map(objectKey));
  return unique([...names.map(definitionKey), ...d.table.spellings, ...d.table.spellings.map(s => s.split(".").at(-1)!)]);
}

/** One qualified table always wins over another object's alias. Short forms may only list candidates. */
export function matching<T extends IndexEntry>(list: T[], query: string) {
  const key = definitionKey(query);
  if (!key) return [];
  if (tableName(query)) {
    const exact = list.filter(d => d.table?.name === key);
    if (exact.length) return exact;
  }
  const fileKey = key.replace(/\.md$/, "");
  return list.filter(d => d.table ? d.keys.includes(key) || fileKey !== key && d.keys.includes(fileKey) : d.keys.includes(objectKey(key)));
}

/** When a qualified name occurs, its suffix is not also a mention of every other table with that short name. */
export function mention(d: IndexEntry, text: string, identified: ReadonlySet<string>) {
  let longest = 0;
  for (const key of d.keys) {
    if (key.length <= 1 || key.length <= longest) continue;
    if (identified.has(key) && d.table?.name !== key) continue;
    if (!d.table || !key.includes(".") && /[^a-z0-9_.$-]/i.test(key)) {
      if (text.includes(key)) longest = key.length;
      continue;
    }
    let i = text.indexOf(key);
    while (i !== -1) {
      if (!/[a-z0-9_.$-]/i.test(text[i - 1] ?? "") && !/[a-z0-9_.$-]/i.test(text[i + key.length] ?? "")) {
        longest = key.length;
        break;
      }
      i = text.indexOf(key, i + 1);
    }
  }
  return longest;
}

/** Validation is shared by ordinary writes and promotions. Changing an alias never renames an existing table. */
export function verifyIdentity(head: Subject, prior?: Subject) {
  if (prior?.table?.name && prior.table.name !== head.table?.name)
    throw new HttpError(409, "原条目的完整表名不同，请核对原引用。另一张表要另建条目");
  if (!head.table && !prior?.table) return;
  if (head.table?.name) return;
  if (prior?.table && !prior.table.name && head.table && definitionKey(head.object) === definitionKey(prior.object) &&
      head.table.multiple === prior.table.multiple && head.table.spellings.join() === prior.table.spellings.join()) return;
  throw new HttpError(400, "新表口径请写明一张表的完整表名，如 sales.orders。只有短名或业务别名时请先核实，不能用它决定覆盖哪一份");
}
export function clashes(head: Subject, path: string, other: IndexEntry) {
  if (head.table) return !!head.table.name && head.table.name === other.table?.name;
  if (other.table) return !head.kind && !!other.table.name && definitionKey(head.object) === other.table.name;
  const keys = keysFor(head, path);
  return keys.some(k => other.keys.includes(k));
}

export type NameIssue = "short" | "multiple" | "duplicate" | "shared";
export function nameIssues(list: IndexEntry[]) {
  const counts = new Map<string, number>(), groups = new Map<string, Set<string>>();
  for (const d of list) {
    if (!d.table) continue;
    if (d.table.name) {
      const k = d.spaceId + "/" + d.table.name;
      counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    for (const key of d.keys.filter(k => !k.includes("."))) {
      const k = d.spaceId + "/" + key;
      if (!groups.has(k)) groups.set(k, new Set());
      groups.get(k)!.add(d.id);
    }
  }
  const out = new Map<string, NameIssue[]>();
  for (const d of list) {
    if (!d.table) continue;
    const issues: NameIssue[] = [];
    if (d.table.multiple) issues.push("multiple");
    else if (!d.table.name) issues.push("short");
    else if ((counts.get(d.spaceId + "/" + d.table.name) ?? 0) > 1) issues.push("duplicate");
    if (d.keys.some(key => (groups.get(d.spaceId + "/" + key)?.size ?? 0) > 1)) issues.push("shared");
    out.set(d.id, issues);
  }
  return out;
}
