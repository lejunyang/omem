/** Recognize the author's labels. A sentence mentioning a field never becomes a declaration of it. */
export type Section = "" | "about" | "question" | "usage" | "column" | "filter" | "warning" | "pending" | "basis";
type Cell = Exclude<Section, "about" | "pending"> | "meaning" | "values";
export type EntryLine = {
  /** Zero-based position in the unchanged file. */
  index: number;
  section: Section;
  text: string;
  cells?: Partial<Record<Cell, string>>;
};

function sectionOf(heading: string): Section {
  const name = heading.replace(/[\s*#]/g, "").replace(/^\d+[.、)）]/, "");
  if (/^(?:字段|列名|关键字段|常用字段)/.test(name)) return "column";
  if (/^(?:是什么|定义|说明|简介)$/.test(name)) return "about";
  if (/^(?:常见误用|易混|不适用|注意事项|适用限制|误用|不能回答|使用限制)/.test(name)) return "warning";
  if (/^(?:适用|场景|用途|使用场景|用法|典型场景|常见场景|业务场景|能回答什么)/.test(name)) return "usage";
  if (/^(?:常见|典型|用户|常用)?(?:问法|问题示例|提问示例)/.test(name)) return "question";
  if (/^(?:怎么查|筛选|去重|过滤|关联条件)/.test(name)) return "filter";
  if (/^(?:依据|证据|来源)/.test(name)) return "basis";
  if (/^(?:待确认|待核实)(?:$|[（(：:])/.test(name)) return "pending";
  return "";
}

function cellOf(label: string): Cell {
  const name = label.replace(/[*\s`]/g, "");
  if (/^(?:关键字段|字段名?|列名|字段名称|column|name)$/i.test(name)) return "column";
  if (/^(?:含义|字段含义|业务含义|说明|描述|释义|中文名|含义[与及/]取值|含义[与及/]说明|comment)$/i.test(name)) return "meaning";
  if (/^(?:常见|常用)?(?:取值|枚举|枚举值|取值范围|示例值|取值说明)$/.test(name)) return "values";
  if (/^(?:用途|用法|场景|适用场景|业务场景|适用条件|使用场景|用途和适用场景)$/.test(name)) return "usage";
  if (/^(?:常见|用户|典型)?(?:问法|问题示例|提问示例)$/.test(name)) return "question";
  if (/^(?:怎么查|过滤|筛选|去重|筛选[和与/]去重|筛选条件|关联条件)$/.test(name)) return "filter";
  if (/^(?:易混|易混口径|常见误用|误用|限制|注意事项|不适用|不适用场景)$/.test(name)) return "warning";
  if (/^(?:依据|证据|来源|引用)$/.test(name)) return "basis";
  return "";
}

const split = (line: string) => line.trim().replace(/^\||(?<!\\)\|$/g, "").split(/(?<!\\)\|/).map(s => s.trim().replace(/\\\|/g, "|"));
const separator = (line: string) => line.includes("|") && split(line).every(s => /^:?-+:?$/.test(s));
export const filled = (s?: string) => !!s && !/^(?:[-—–…]+|待[补定写核]|待确认|待核实|未知|暂无|未填|TBD|N\/A)$/i.test(s.trim());

export function* entryLines(text: string, options?: { includeProse?: boolean }): Generator<EntryLine> {
  const lines = text.split(/\r?\n/);
  let section: Section = "", fence = "", comment = false, pendingLevel = 0;
  let headers: Cell[] = [];
  for (const [index, raw] of lines.entries()) {
    const line = raw.trim();
    const code = /^(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (code?.startsWith(fence) && code === line) fence = "";
      continue;
    }
    if (comment || line.startsWith("<!--")) {
      comment = !line.includes("-->");
      continue;
    }
    if (code) { fence = code; headers = []; continue; }
    if (!line || /^(?:    |\t)/.test(raw) || line.startsWith(">")) { headers = []; continue; }
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    if (heading) {
      const level = heading[1].length;
      if (!pendingLevel || level <= pendingLevel) {
        section = sectionOf(heading[2]);
        pendingLevel = section === "pending" ? level : 0;
      }
      headers = [];
      continue;
    }
    // 自定义小节仍有可核对的出处。只认正文，不借表头推测它声明了哪些字段。
    if (!section) {
      if (options?.includeProse) yield { index, section, text: line };
      continue;
    }
    if (line.includes("|")) {
      if (separator(line)) continue;
      if (separator(lines[index + 1] ?? "")) {
        headers = split(line).map(cellOf);
        continue;
      }
      if (headers.length) {
        const parts = split(line), cells: EntryLine["cells"] = {};
        if (parts.length === headers.length) for (const [j, key] of headers.entries()) {
          if (key && filled(parts[j]) && headers.indexOf(key) === headers.lastIndexOf(key)) cells[key] = parts[j];
        }
        yield { index, section, text: line, cells };
        continue;
      }
    }
    headers = [];
    yield { index, section, text: line.replace(/^[-*+]\s+/, "").trim() };
  }
}

export function rowKey(row: EntryLine) {
  const key = row.cells?.column?.replace(/[`*]/g, "").trim();
  return key && !/[,，、;；/\n]/.test(key) && filled(key) ? key : undefined;
}
