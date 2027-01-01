import { recordText as clean } from "./text.ts";
import type { App } from "../../../core/app.ts";
import { all, dbTurn, one } from "../../../core/db.ts";
import { HttpError, json, localStamp } from "../../../core/util.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { closedClassOf } from "../../../kernel/modules/context-classes.ts";
import { contextActive } from "../../../kernel/modules/context-state.ts";
import { visibleBranchIds } from "../../items/members/member-work.ts";
import { findItem, type Item } from "../../items/store.ts";
import { descendantIds } from "../../items/tree.ts";
import { nextOf } from "../../items/work/lines.ts";
import { itemMaterials } from "../../items/work/materials.ts";
import { visibleRecords } from "../../search/objects/records.ts";
import { hrefFor, sourceRange, withRange } from "../../shared/addresses/address.ts";
import { recordHref, recordTag } from "../../shared/addresses/record.ts";
import { sourceForReaders } from "../../shared/addresses/resolve.ts";
import { sourceAddress } from "../../shared/addresses/source.ts";
import { sourceFlags } from "../../sources/guard.ts";
import { notesOf, notesOn } from "../../sources/intake/attention.ts";
import { readSource } from "../../sources/store.ts";

const status = { open: "进行中", waiting: "等待中", snoozed: "暂缓", done: "已完成", cancelled: "已取消", expired: "已过期", candidate: "候选" };
const plain = (s: string) => clean(s).replace(/[\\`*_{}[\]<>|#~$&]/g, "\\$&");

async function evidence(app: App, user: string, space: string, ref: string) {
  const source = await sourceForReaders(app, ref, [user], [space]);
  if (!source || source.id !== source.original.id || source.original.visibility !== "space" || source.original.space_id !== space) return null;
  const id = source.id;
  if (await one(app.db, "select 1 from erasure_items where kind='source' and ref=? and state in ('rewrite','masked','hidden')", id)) return null;
  const address = await sourceAddress(app, id);
  if (!address || address.space !== space || clean(address.path) !== address.path ||
      address.kind === "definitions" && !contextActive("definitions")) return null;
  const { source: doc } = await readSource(app, id, 1, 1);
  if (!doc.lines || doc.level?.level === "ignore") return null;
  const notes = (await notesOf(app, [id])).get(id);
  const flags = await sourceFlags(app, id);
  return (from?: number, to?: number) => {
    if (to && to > doc.lines!) return null;
    if (flags.some(f => f.lineStart <= (to ?? Infinity) && f.lineEnd >= (from ?? 1))) return null;
    if (notesOn(notes, from, to).some(n => ["wrong", "outdated", "exclude"].includes(n.kind))) return null;
    const range = from ? " · 第" + from + (to !== from ? "–" + to : "") + "行" : "";
    return "[" + (plain(doc.title) || "原文") + range + "](" + hrefFor(withRange(address, from, to)) + ")";
  };
}

type Change = { id: string; item_id: string; at: string; updated_at: string; summary: string; detail: string | null; risk: string | null; next: string | null; refs: string };

/** 整线现状和建议可能提到任何下级事项，只有全部可见时才能展示。 */
export async function lineDocument(app: App, user: string, space: string, tag: string): Promise<{
  body: string; updatedAt: string; title: string; href: string; id: string;
} | null> {
  return dbTurn(async () => {
    if (!/^~[a-f0-9]{12}$/.test(tag) || !contextActive("pages") || !await can(app, user, "wiki.view", space)) return null;
    const records = (await visibleRecords({ app, readers: [user], spaces: [space] }, "lines", tag))
      .filter(r => r.space === space && recordTag(space, "lines", r.key) === tag);
    if (records.length !== 1) return null;
    const { key: id } = records[0];
    const title = clean(records[0].title), href = recordHref(space, "lines", title, id);
    const line = await findItem(app, id);
    if (!line || line.parentId) return null;
    let branch: Set<string>;
    try {
      branch = new Set(await visibleBranchIds(app, line, user));
    } catch (e) {
      if (e instanceof HttpError && e.status === 404) return null;
      throw e;
    }
    const hidden = new Set((await all<{ kind: string; ref: string }>(app.db,
      "select kind,ref from erasure_items where kind in ('item','item-next','item-change') and state in ('rewrite','masked','hidden')"))
      .map(r => r.kind + ":" + r.ref));
    const sources = new Map<string, Awaited<ReturnType<typeof evidence>>>();
    const items = new Map<string, Item>();
    // 只有事项事件持有行锚点。沿用本事项的现行位置，不把其他事项的旧行号套过来。
    type Anchor = { source_id: string; line_start: number; line_end: number; state: string; cur_start: number | null; cur_end: number | null };
    const anchors = new Map<string, Anchor[]>();
    async function links(itemId: string, refs: string[]) {
      const out = new Set<string>();
      for (const ref of refs) {
        if (items.has(ref.replace(/^item:/, ""))) continue;
        const m = /^src:([\w-]+)(?:#(.+))?$/.exec(ref);
        if (!m) return null;
        const range = sourceRange(m[2]);
        if (!range) return null;
        let { from, to } = range;
        if (from) {
          if (!anchors.has(itemId)) anchors.set(itemId, await all<Anchor>(app.db,
            `select a.source_id,a.line_start,a.line_end,a.state,a.cur_start,a.cur_end from cite_anchors a
             join item_events e on a.holder='item-event:' || e.sync_key where e.item_id=?`, itemId));
          const matches = anchors.get(itemId)!.filter(a => a.source_id === m[1] && a.line_start === from && a.line_end === to);
          if (matches.some(a => a.state === "changed" || a.state === "gone")) return null;
          const moved = matches.find(a => a.state === "moved");
          if (moved) {
            if (!moved.cur_start || !moved.cur_end || matches.some(a => a.cur_start !== moved.cur_start || a.cur_end !== moved.cur_end)) return null;
            from = moved.cur_start;
            to = moved.cur_end;
          }
        }
        if (!sources.has(m[1])) sources.set(m[1], await evidence(app, user, space, m[1]));
        const link = sources.get(m[1])?.(from, to);
        if (!link) return null;
        out.add(link);
      }
      return [...out].join("　");
    }

    const refs = new Map<string, string>();
    const materials = new Set<string>();
    let partial = false;
    for (const key of [id, ...await descendantIds(app, id)]) {
      const item = key === id ? line : branch.has(key) && !hidden.has("item:" + key) ? await findItem(app, key) : null;
      if (!item || item.spaceId !== space || item.visibility === "private" || item.status === "candidate" ||
          closedClassOf("items", item) || item.parentId && !items.has(item.parentId)) {
        partial = true;
        continue;
      }
      const cited = await links(key, item.sourceRefs);
      if (cited === null) {
        partial = true;
        if (key !== id) continue;
      } else refs.set(key, cited);
      items.set(key, item);
      for (const m of await itemMaterials(app, key)) {
        const link = m.kind === "source" ? await links(key, ["src:" + m.ref]) : null;
        if (!link) partial = true;
        else materials.add(link);
      }
    }

    const day = (at: string) => /^\d{4}-\d\d-\d\d/.exec(localStamp(at, app.config.timezone))?.[0] ?? "";
    let updatedAt = line.updatedAt;
    const touch = (at: string) => { if (at > updatedAt) updatedAt = at; };
    const sections = [`**${status[line.status]}** · ${day(line.createdAt)} 建立` +
      (line.dueAt ? " · " + day(line.dueAt) + " 截止" : "") + (line.phase === "watching" ? " · 观察中" : "")];
    function section(name: string, rows: string[]) {
      if (rows.length) sections.push("## " + name + "\n\n" + rows.join("\n"));
    }
    if (refs.has(id)) section("目标", [plain(line.detail), line.waitingOn && "等待 " + plain(line.waitingOn), refs.get(id)]
      .filter((s): s is string => !!s));
    const tasks: string[] = [], updates: string[] = [], steps: string[] = [];
    for (const child of items.values()) {
      if (child.id === id) continue;
      touch(child.updatedAt);
      const parent = child.parentId && child.parentId !== id ? plain(items.get(child.parentId)!.title) + " / " : "";
      tasks.push("- " + [status[child.status], parent + plain(child.title), child.dueAt && day(child.dueAt) + " 截止",
        child.waitingOn && "等待 " + plain(child.waitingOn), refs.get(child.id)].filter(Boolean).join(" · "));
    }
    const ids = [...items.keys()];
    const changes = await all<Change>(app.db,
      `select id,item_id,at,updated_at,summary,detail,risk,next,refs from item_changes
       where item_id in (${ids.map(() => "?").join(",")}) and status in ('confirmed','noted') and noise=0 order by at desc,id desc limit 200`, ...ids);
    for (const change of changes) {
      const cited = await links(change.item_id, json<string[]>(change.refs, []));
      if (cited === null || hidden.has("item-change:" + change.id)) { partial = true; continue; }
      touch(change.updated_at);
      const subject = change.item_id === id ? "" : plain(items.get(change.item_id)!.title) + " · ";
      updates.push("- **" + day(change.at) + "**　" + subject + plain(change.summary) + (cited ? "　" + cited : ""));
      if (change.detail && !clean(change.summary).endsWith(clean(change.detail))) updates.push("  - " + plain(change.detail));
      if (change.risk) updates.push("  - 风险　" + plain(change.risk));
      if (change.next) updates.push("  - 后续　" + plain(change.next));
    }
    if (!partial) for (const step of await nextOf(app, id)) {
      const cited = await links(id, step.refs);
      if (cited === null || hidden.has("item-next:" + step.id)) continue;
      touch(step.updatedAt);
      steps.push("- " + [step.status === "doing" ? "进行中" : "待办", plain(step.text), plain(step.why), cited].filter(Boolean).join(" · "));
    }
    const now = !partial && line.now;
    if (now) {
      touch(now.at);
      section("当前进展", [plain(now.text), now.summary && plain(now.summary)].filter((s): s is string => !!s));
      section("参与分工", now.people.map(p => "- **" + plain(p.name) + "**　" + plain(p.role)));
      section("每周进展", now.weeks.map(w => "- **" + plain(w.label) + "**　" + plain(w.text)));
    }
    section("下一步", steps);
    section("相关事项", tasks);
    section("关键变化", updates);
    section("相关材料", [...materials].map(link => "- " + link));
    return { body: sections.join("\n\n"), updatedAt, title, href, id };
  });
}
