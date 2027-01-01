import type { App } from "../../../core/app.ts";
import { one } from "../../../core/db.ts";
import { listSpaces } from "../../../core/spaces.ts";
import { allowsPageWriting } from "../auto-writing.ts";
import { askedAbout, DEMAND_DAYS, questionsAsked, type Question } from "./demand.ts";
import { released, type NominationRow } from "./nominations.ts";
import { guessedKinds } from "../origin.ts";

/**
 * 先等着的页面提名：设置 → 检索与记忆 → 提名、核查与写作的批次里的两个开关（`wiki.distill.writing`）。
 *
 * `askedOnly`：推测以后会用到的先不写，等近 30 天有人问到相近的问题。同事多半在自己的对话里问，所以问到一个业务空间的，
 * 这个空间和各人个人空间里的查询都算。下面几种不用等：回答问题或回看真处理过的事时提的；要改的那页近 30 天有人看过；上一批看过、这批先写的；本人点了写的。
 * `personal` 关掉时，个人空间不自动写页面，本人点了写的除外。口径另按业务空间和依据判断。
 * 案例不单独放行：读文档时提的案例没有人遇到过，和别的推测一样等。
 */
export const HOLDS = { manual: "空间已关闭自动补写 Wiki", personal: "个人空间不自动写页面", unasked: "还没人问过" };

export async function heldNominations(app: App, rows: NominationRow[], at: number, given?: Question[]): Promise<Map<string, string>> {
  const { askedOnly, personal } = app.config.wiki.distill.writing;
  const held = new Map<string, string>();
  if (!rows.length) return held;
  const spaces = await listSpaces(app);
  const manual = new Set(spaces.filter(s => !allowsPageWriting(s)).map(s => s.id));
  if (!manual.size && !askedOnly && personal) return held;
  const questions = given ?? (askedOnly ? await questionsAsked(app, at) : []);
  const own = new Set(spaces.filter(s => s.kind === "personal").map(s => s.id));
  const since = new Date(at - DEMAND_DAYS * 86400_000).toISOString().slice(0, 10);
  const asked = new Map<string, ReturnType<typeof askedAbout>>();
  for (const n of rows) {
    if (released(n.note)) continue;
    if (manual.has(n.space_id)) { held.set(n.id, HOLDS.manual); continue; }
    if (!personal && own.has(n.space_id)) { held.set(n.id, HOLDS.personal); continue; }
    if (!askedOnly || n.note.startsWith("later:")) continue;
    if (!asked.has(n.space_id)) asked.set(n.space_id, askedAbout(questions.filter(q => q.space === n.space_id || (q.personal && !own.has(n.space_id)))));
    if (asked.get(n.space_id)!(`${n.object ?? ""} ${n.conclusion}`)) continue;
    if (!(await guessedKinds(app, n.id)).length) continue;
    const page = n.target?.startsWith("page:") ? n.target.slice(5) : null, cut = page?.indexOf("/") ?? -1;
    if (page && await one(app.db, "select 1 from page_reads where space_id = ? and slug = ? and day >= ? and n > 0", page.slice(0, cut), page.slice(cut + 1), since)) continue;
    held.set(n.id, HOLDS.unasked);
  }
  return held;
}
