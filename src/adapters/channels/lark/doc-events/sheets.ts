import type { App } from "../../../../core/app.ts";
import { run } from "../../../../core/db.ts";
import { truncate } from "../../../../core/util.ts";

export const SNAPSHOT_MAX = 400_000;

// ---- spreadsheets: rows compared with the last copy --------------------------------------------------------

/**
 * A spreadsheet's edit event only says someone edited it. Its worksheets are kept with the subscription
 * (`snapshot`, JSON) as one line per row — “column: value；…” with the header row's names, blank rows
 * kept empty so a line's place is its row — and compared line by line (lineDiff, as for documents).
 * Big sheets keep their first rows only, within these limits; the rest is not compared.
 */
const SHEET_ROWS_MAX = 2000;
const SHEETS_MAX = 20;
const ROW_CHARS_MAX = 1000;
type SheetCopy = { title: string; header: string; rows: string[]; more?: boolean };
export type SheetsCopy = { sheets: Record<string, SheetCopy> };

/** One data row as text: the header's names for its cells, empty cells left out; a blank row is "". */
export function rowText(header: string[], row: string[]) {
  const width = Math.max(header.length, row.length);
  const parts: string[] = [];
  for (let i = 0; i < width; i++) {
    const v = (row[i] ?? "").replace(/\s+/g, " ").trim();
    if (!v) continue;
    const h = (header[i] ?? "").replace(/\s+/g, " ").trim() || `第 ${i + 1} 列`;
    parts.push(`${h}：${v}`);
  }
  return truncate(parts.join("；"), ROW_CHARS_MAX);
}

/** All worksheets of a spreadsheet as rows, read with the owner's lark-cli like a document is. */
async function readSheets(token: string): Promise<SheetsCopy> {
  const { larkCli } = await import("../../../../channels/lark-cli.ts");
  const { csvRows, sheetCsv } = await import("../../../../channels/lark-docs.ts");
  const v = await larkCli(["api", "GET", `/open-apis/sheets/v3/spreadsheets/${encodeURIComponent(token)}/sheets/query`, "--as", "user"], 30_000);
  const list = ((v?.data ?? v)?.sheets ?? []) as { sheet_id?: string; title?: string; resource_type?: string }[];
  const out: SheetsCopy = { sheets: {} };
  let budget = SNAPSHOT_MAX;
  for (const s of list.filter((x) => x.sheet_id && (!x.resource_type || x.resource_type === "sheet")).slice(0, SHEETS_MAX)) {
    const all = csvRows(await sheetCsv(token, s.sheet_id!), true);
    const header = all[0] ?? [];
    const rows: string[] = [];
    let more = all.length - 1 > SHEET_ROWS_MAX;
    for (const r of all.slice(1, SHEET_ROWS_MAX + 1)) {
      const line = rowText(header, r);
      if (budget - line.length < 0) {
        more = true;
        break;
      }
      budget -= line.length + 4;
      rows.push(line);
    }
    out.sheets[s.sheet_id!] = { title: s.title ?? s.sheet_id!, header: header.join("	"), rows, ...(more ? { more } : {}) };
  }
  return out;
}

/** Keep a spreadsheet's rows as the copy the next edit is compared with. */
export async function keepSheetCopy(app: App, token: string) {
  const copy = await readSheets(token);
  run(app.db, "update lark_doc_subscriptions set snapshot = ? where file_token = ?", JSON.stringify(copy), token);
  return copy;
}

/**
 * The rows that differ from the last copy: a line the last copy did not have. One whose row held other
 * text that is gone now is `edited`; otherwise (inserted, or moved into a blank row) `added`.
 */
export function rowChanges(before: string[], after: string[]) {
  const { added, removed } = lineDiff(before.join("\n"), after.join("\n"));
  const count = (list: string[]) => list.reduce((m, l) => m.set(l, (m.get(l) ?? 0) + 1), new Map<string, number>());
  const fresh = count(added);
  const gone = count(removed);
  const out: { row: number; text: string; action: "added" | "edited" }[] = [];
  after.forEach((line, i) => {
    const t = line.trim();
    if (!t || !(fresh.get(t) ?? 0)) return;
    fresh.set(t, fresh.get(t)! - 1);
    const was = before[i]?.trim();
    const edited = !!was && was !== t && (gone.get(was) ?? 0) > 0;
    if (edited) gone.set(was, gone.get(was)! - 1);
    // Row 1 is the header: data row i is row i + 2.
    out.push({ row: i + 2, text: t, action: edited ? "edited" : "added" });
  });
  return out;
}

/** Lines in one text and not the other (as many times as they are added), for what an edit changed. */
export function lineDiff(before: string, after: string) {
  const lines = (s: string) => s.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const count = (list: string[]) => list.reduce((m, l) => m.set(l, (m.get(l) ?? 0) + 1), new Map<string, number>());
  const a = count(lines(before));
  const b = count(lines(after));
  const added: string[] = [];
  const removed: string[] = [];
  for (const l of lines(after)) if ((a.get(l) ?? 0) > 0) a.set(l, a.get(l)! - 1); else added.push(l);
  for (const l of lines(before)) if ((b.get(l) ?? 0) > 0) b.set(l, b.get(l)! - 1); else removed.push(l);
  return { added, removed };
}

/**
 * The people an @ in document markdown names: lark-cli writes them as `<mention-user id="…" …>`
 * (with the name as an attribute or inside the tag); omem's own copies as `<at id="…">name</at>`.
 */
export function mentionsIn(text: string) {
  const out: { id?: string; name?: string }[] = [];
  const re = /<(mention-user|at)\b([^>]*?)(?:\/>|>([^<]*)<\/\1>|>)/g;
  for (const m of text.matchAll(re)) {
    const attr = (k: string) => new RegExp(`\\b${k}="([^"]*)"`).exec(m[2])?.[1];
    const id = attr("id") ?? attr("user_id") ?? attr("open_id");
    const name = attr("name") ?? m[3]?.trim();
    if (id || name) out.push({ ...(id ? { id } : {}), ...(name ? { name } : {}) });
  }
  return out;
}
