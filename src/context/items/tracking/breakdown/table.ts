import { seqEvery, seqFilter, seqFlatMap } from "../../../../core/seq.ts";
import type { App } from "../../../../core/app.ts";
import { all, one } from "../../../../core/db.ts";
import { nameForOthers } from "../../../../core/users.ts";
import { HttpError } from "../../../../core/util.ts";
import { privatelyHeld } from "../../../../kernel/identity/visibility/private.ts";
import type { ExternalItem } from "../../../../kernel/modules/plugins/types.ts";
import { refsVisible } from "../../../sources/findings.ts";
import { entryCite } from "../../../sources/shared/cites.ts";
import { mayFollow } from "../../members/people.ts";
import type { Item } from "../../store.ts";
import { boardOf, piecesOf, type Piece } from "../plan/board.ts";
import { milestonesOf } from "../plan/store.ts";
import { matchChoices } from "../people.ts";
import { tiersOf } from "../tiers.ts";
import type { BreakdownInput, Row, Table } from "./schema.ts";

/** 拆分表怎么来、对不对（docs/v2/loops/team-tracking.md 4.2）。提出、改过再交、真正建之前都按这里核对。 */
const rowOf = ({ item, tier, due }: Piece): Row => ({ key: item.id, item: item.id, title: item.title, detail: "", owner: item.userId, tier, due, waits: [], milestone: null, basis: [] });

/** 外部系统里挂在这条线的单子下面、还没挂过来的子单。 */
async function subTickets(app: App, line: Item, under: Set<string>): Promise<string[]> {
  const rows = await all<{ item_id: string; parent_id: string | null; provider: string; external_key: string; snapshot: string }>(app.db, `select l.item_id,i.parent_id,l.provider,l.external_key,l.snapshot from external_item_links l
    join item_provider_targets t on t.id=l.target_id join items i on i.id=l.item_id where t.scope='space' and i.space_id=? and l.dismissed=0 and i.kind<>'line' and i.status not in ('candidate','done','cancelled','expired') order by i.created_at,i.id`, line.spaceId);
  const keys = new Set(rows.filter(r => under.has(r.item_id)).map(r => `${r.provider} ${r.external_key}`)), found: string[] = [];
  // 子单下面还有子单的，一层一层找。
  for (let more = true; more;) {
    more = false;
    for (const r of rows) {
      const { parentKey } = JSON.parse(r.snapshot) as ExternalItem;
      if (under.has(r.item_id) || r.parent_id || found.includes(r.item_id) || !parentKey || !keys.has(`${r.provider} ${parentKey}`)) continue;
      keys.add(`${r.provider} ${r.external_key}`); found.push(r.item_id); more = true;
    }
  }
  return found;
}
/** 已经有的：线下面没结束的，加上外部系统里的子单。先用它们，不重复拆。 */
export async function existingRows(app: App, line: Item): Promise<Row[]> {
  const now = new Date(), board = await boardOf(app, line.id, now), subs = await piecesOf(app, await subTickets(app, line, new Set(board.keys())), now);
  return [...board.values(), ...subs.values()].filter(p => !p.over).map(rowOf);
}

/** 能分给谁：进得去这个空间、能看工作线的人。 */
export const peopleFor = async (app: App, line: Item) => seqFilter(await matchChoices(app, line.spaceId), u => mayFollow(app, u.id, line));

/** 助手交来的补成整张表：人的名字换成编号，没提到的已有事项也列上。 */
export async function tableFrom(app: App, line: Item, input: BreakdownInput): Promise<Table> {
  const have = await existingRows(app, line), people = await peopleFor(app, line), wrong: string[] = [], old = await milestonesOf(app, line.id);
  // 已有的事项在表里用它自己的编号，别的行写的先后跟着换过来。
  const keys = new Map(input.rows.map(r => [r.key, r.item ?? r.key])), waits = (r: BreakdownInput["rows"][number]) => r.waits.map(k => keys.get(k) ?? k);
  const rows = input.rows.flatMap((r): Row[] => {
    if (r.item) {
      const mine = have.find(h => h.item === r.item);
      if (!mine) { wrong.push(`${r.key}：${r.item} 不在这条线下面，也不是它单子的子单`); return []; }
      return [{ ...mine, tier: r.tier ?? mine.tier, waits: waits(r), milestone: r.milestone ?? null, basis: r.basis }];
    }
    if (!r.title) { wrong.push(`${r.key}：写标题；已经有的事项写 item`); return []; }
    if (!r.basis.length) wrong.push(`「${r.title}」没有依据：写它是从需求文档或群里的哪几行来的`);
    const named = r.owner ? people.filter(p => p.id === r.owner || p.name === r.owner) : [];
    if (r.owner && named.length !== 1) wrong.push(`「${r.title}」的负责人“${r.owner}”${named.length ? "有同名的，写 id" : "不在能分给的人里"}`);
    return [{ key: r.key, item: null, title: r.title, detail: r.detail ?? "", owner: named.length === 1 ? named[0].id : null, tier: r.tier ?? null, due: r.due ?? null, waits: waits(r), milestone: r.milestone ?? null, basis: r.basis }];
  });
  if (wrong.length) refuse(wrong);
  const milestones = input.milestones.map(m => { const same = old.find(x => x.name === m.name); return { key: m.key, id: same?.id ?? null, name: m.name, due: m.due ?? same?.due ?? null, columns: m.columns }; });
  return { rows: [...rows, ...have.filter(h => !rows.some(r => r.item === h.item))], milestones };
}
function refuse(wrong: string[]): never { throw new HttpError(400, `拆分表没有收下：\n${wrong.map(w => `- ${w}`).join("\n")}`); }

/** 沿着表里的先后走一遍，绕成一圈的说出来。 */
function circle(rows: Row[]): string[] | null {
  const at = new Map(rows.map(r => [r.key, r])), done = new Set<string>();
  const walk = (key: string, path: string[]): string[] | null => {
    if (path.includes(key)) return [...path.slice(path.indexOf(key)), key].map(k => at.get(k)!.title);
    if (done.has(key)) return null;
    for (const next of at.get(key)?.waits ?? []) { const found = walk(next, [...path, key]); if (found) return found; }
    done.add(key);
    return null;
  };
  for (const r of rows) { const found = walk(r.key, []); if (found) return found; }
  return null;
}

/**
 * 一次列全哪里不对。`building` 是马上要建：每件新的都要有负责人。`refs` 是依据能用的那些：提出时核对过，之后材料删了或收了权限，
 * 不挡着人确认。返回照现在的样子补过的表：已有的事项，标题、负责人和日期以它自己的为准。
 */
export async function checkTable(app: App, line: Item, table: Table, o: { building: boolean; refs: (refs: string[]) => boolean | Promise<boolean> }): Promise<Table> {
  const have = new Map((await existingRows(app, line)).map(r => [r.item!, r])), people = new Set((await peopleFor(app, line)).map(p => p.id)), { tiers } = await tiersOf(app, line.spaceId);
  const keys = new Set(table.rows.map(r => r.key)), stones = new Set(table.milestones.map(m => m.key)), known = new Set((await milestonesOf(app, line.id)).map(m => m.id)), wrong: string[] = [];
  if (keys.size !== table.rows.length || stones.size !== table.milestones.length) wrong.push("有两行用了同一个编号");
  const rows = await seqFlatMap(table.rows, async (r): Promise<Row[]> => {
    const mine = r.item ? have.get(r.item) : undefined;
    if (r.item && !mine) { wrong.push(`「${r.title}」已经结束，或者不在这条线上了：把这一行去掉`); return []; }
    if (!mine) {
      if ([...have.values()].some(h => h.title === r.title)) wrong.push(`「${r.title}」已经有了，用那一件（item 写 ${[...have.values()].find(h => h.title === r.title)!.item}），不要再拆一件`);
      if (r.owner && !people.has(r.owner)) wrong.push(`「${r.title}」不能分给${await nameForOthers(app, r.owner)}：他看不到这条线`);
      if (!r.owner && o.building) wrong.push(`「${r.title}」还没选负责人`);
    }
    if (r.tier && r.tier !== mine?.tier && !tiers.some(t => t.id === r.tier)) wrong.push(`「${r.title}」的级别 ${r.tier} 不在清单里，可选：${tiers.map(t => `${t.id}（${t.label}）`).join("、")}`);
    if (r.milestone && !stones.has(r.milestone)) wrong.push(`「${r.title}」写的里程碑 ${r.milestone} 不在表里`);
    const lost = r.waits.filter(k => !keys.has(k));
    if (lost.length) wrong.push(`「${r.title}」要等的 ${lost.join("、")} 不在表里`);
    if (r.basis.length && !await o.refs(r.basis)) wrong.push(`「${r.title}」的依据里有找不到、读不到，或者不在这个空间里的材料`);
    return [mine ? { ...mine, tier: r.tier, waits: r.waits, milestone: r.milestone, basis: r.basis } : r];
  });
  const fresh = rows.filter(r => !r.item).map(r => r.title), twice = fresh.find((t, i) => fresh.indexOf(t) !== i);
  if (twice) wrong.push(`有两行都叫「${twice}」`);
  for (const m of table.milestones) {
    if (m.id && !known.has(m.id)) wrong.push(`里程碑「${m.name}」已经删掉了：换一个，或者当新的加`);
    if (!rows.some(r => r.milestone === m.key)) wrong.push(`里程碑「${m.name}」下面一件都没有`);
  }
  const loop = wrong.length ? null : circle(rows);
  if (loop) wrong.push(`先后绕成了一圈：${loop.map(t => `「${t}」`).join(" → ")}`);
  if (wrong.length) refuse(wrong);
  return { rows, milestones: table.milestones };
}
/** 依据要在这个空间里、他读得到，没有设成“仅私下”：拆出来的事线上的人都看得到。 */
export const readable = (app: App, line: Item, userId: string) => async (refs: string[]) => {
  const ids = [...new Set(refs.map(r => r.slice(4).split("#")[0]))];
  return await refsVisible(app, userId, ids.map(id => `src:${id}`)) && !(await privatelyHeld(app, "source", ids)).size
    && await seqEvery(ids, async id => ((await entryCite(app, id))?.entry.spaceId ?? (await one<{ space_id: string }>(app.db, "select space_id from sources where id=?", id))?.space_id) === line.spaceId);
};
