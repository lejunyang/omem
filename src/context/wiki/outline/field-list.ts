/** 栏目的字段写什么。日期读成 2026-12-31，数字取小节里的第一个数。 */
export const fieldTypes = { text: "文字", date: "日期", number: "数字", choice: "选项" } as const;
export type FieldType = keyof typeof fieldTypes;
export const fieldKinds = ["page", "guide", "concept", "howto", "reference", "topic", "project"];
export const checkModes = { hint: "缺项时提示", required: "要写明", evidence: "要写明并引用原文行段" } as const;

type Slot = { id: string; name: string; folder: string };
const folder = (s: Slot) => s.folder.replace(/^\/+|\/+$/g, "").normalize("NFKC");

/** 组合模板时只允许追加。按编号、名称和目录分别查重，整套选择也只扫一遍。 */
export function templateSlots(current: Slot[]) {
  const ids = new Map<string, Slot>(), names = new Set<string>(), folders = new Map<string, Slot>();
  function add(s: Slot) {
    ids.set(s.id, s);
    names.add(s.name.normalize("NFKC"));
    folders.set(folder(s), s);
  }
  for (const s of current) add(s);
  function conflict(s: Slot) {
    if (names.has(s.name.normalize("NFKC"))) return "已有同名栏目";
    const id = ids.get(s.id), dir = folders.get(folder(s));
    if (id) return `与「${id.name}」的编号相同`;
    if (dir) return `与「${dir.name}」使用同一目录`;
    return "";
  }
  return { add, conflict };
}

const norm = (s: string) => s.normalize("NFKC").toLowerCase();
export function sectionMatches(s: Slot & { answers: string; when: string; collect: string; readers: string[] }, query: string, extra: string[] = []) {
  const term = norm(query.trim());
  return !term || [s.id, s.name, s.folder, s.when, s.answers, s.collect, ...s.readers, ...extra].some(text => norm(text).includes(term));
}
