import { all, one } from "../../../core/db.ts";
import { type OpenHit, registerSearchKind } from "../../search/rows/kinds.ts";
import { snippet } from "../../search/snippet.ts";
import { recordHref, recordLabel, recordTag } from "../../shared/addresses/record.ts";
import { erasing } from "../../shared/erased.ts";
import { APPEND_ONLY } from "../links/anchor.ts";
import { personName, spaceProfileRecords, STALE_AFTER_DAYS } from "../profiles.ts";

const DAY = 86_400_000;
/** 第一处依据是哪份材料。一条事实的依据不都在同一个空间时谁也不给（spaceProfileRecords），所以看一处就知道它归哪个空间。 */
const FIRST = "substr(json_extract(f.refs, '$[0]'), 5, instr(json_extract(f.refs, '$[0]') || '#', '#') - 5)";
/**
 * 过期的不收：聊过的话题一直在攒，不去掉会把还有效的挤出候选。按天算，当天过期的读回时再挡。
 * 材料删没删、给谁看排在正文后面，从表里取要翻过整篇正文，几千条就是一秒；`o` 走的索引带着这几列，正文不用碰。
 */
const facts = () => {
  const old = Object.entries(STALE_AFTER_DAYS).map(([aspect, days]) => `f.aspect = '${aspect}' and f.updated_at < '${new Date(Date.now() - days * DAY).toISOString().slice(0, 10)}'`);
  return `profile_facts f join sources s on s.id = ${FIRST}
      join sources o indexed by sources_space_visibility on o.space_id = s.space_id and o.deleted_at is null and o.kind = s.kind and o.visibility = 'space' and o.id = s.id
    where f.superseded_at is null and f.retracted = 0 and f.stale_at is null and not ${erasing("profile", "f.id")} and not (${old.join(" or ")})
      and (f.item_id is null or exists (select 1 from items i where i.id = f.item_id and i.status not in ('done', 'cancelled', 'expired')))`;
};
/** 群名跟着群里的那份材料走，改了名要重建。 */
const CHAT = "substr(f.subject, 1, 5) = 'chat:'";

type FactRow = { id: string; subject: string; topic: string | null; text: string; updated_at: string; space_id: string; title: string; uri: string };
const said = (f: { topic: string | null; text: string }) => [f.topic, f.text].flatMap(t => t ? [recordLabel(t)] : []).join("：");

/**
 * 一条事实一个条目，不按人或群合成一条：能不能看要按每条事实的依据分别判，合在一起时，最贴的那条这个读者看不到，
 * 他能看的那条也跟着没了。结果按人或群合（`id`）。
 */
registerSearchKind({
  kind: "profiles", names: ["profiles", "people"], needs: ["people", "sources"],
  get versions() {
    return `select f.id, '1:' || f.updated_at || ':' || s.space_id || ':' || case when ${CHAT} then s.title else '' end version from ${facts()}`;
  },
  type: "profile", label: "画像", meaning: "画像语义", usual: { max: 1 },
  items: async (app, ids) => {
    const rows = await all<FactRow>(app.db, `select f.id,f.subject,f.topic,f.text,f.updated_at,s.space_id,s.title,s.uri from ${facts()} and f.id in (select value from json_each(?))`, JSON.stringify(ids));
    const names = new Map<string, string>();
    for (const { subject, title, uri } of rows) {
      const key = subject.slice(subject.indexOf(":") + 1);
      if (!subject.startsWith("chat:")) { if (!names.has(subject)) names.set(subject, await personName(app, key) ?? ""); }
      else if (title !== key && (uri === `lark:${key}` || uri.startsWith(`lark:${key}@`))) names.set(subject, title);
    }
    return rows.map(f => ({
      id: f.id, kind: "profiles", spaceId: f.space_id, at: f.updated_at, title: recordLabel(names.get(f.subject) ?? ""),
      rows: [{ part: "body" as const, text: said(f) }],
    }));
  },
  restingOn: async (app, source) => {
    const s = await one<{ kind: string }>(app.db, "select kind from sources where id = ?", source);
    // 聊天这类只增不改的材料不留锚，从依据里找。
    return s && APPEND_ONLY.has(s.kind)
      ? (await all<{ id: string }>(app.db, "select id from profile_facts where superseded_at is null and retracted = 0 and instr(refs, ?) > 0", `src:${source}#`)).map(f => f.id)
      : (await all<{ holder: string }>(app.db, "select distinct holder from cite_anchors where source_id = ? and holder like 'pf:%'", source)).map(a => a.holder.slice(3));
  },
  open: async (app, found, { query, keepWholeRefs, readers }) => new Map((await spaceProfileRecords(app, readers, null, { facts: [...found.keys()] }))
    .flatMap(p => p.facts.map((f): [string, OpenHit] => [f.id, {
      type: "profile", id: `${p.space}/${recordTag(p.space, "profiles", p.subject)}`, spaceId: p.space, title: recordLabel(p.title), path: "", at: f.updatedAt,
      uri: recordHref(p.space, "profiles", p.title, p.subject), snippet: snippet(said(f), query, 360, keepWholeRefs),
    }]))),
});
