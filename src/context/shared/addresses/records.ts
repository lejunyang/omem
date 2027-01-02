import { all, dbTurn, one } from "../../../core/db.ts";
import { HttpError } from "../../../core/util.ts";
import { readersFor } from "../../../kernel/identity/run-subjects.ts";
import { contextActive } from "../../../kernel/modules/context-state.ts";
import type { ToolContext } from "../../../kernel/tools/context.ts";
import { itemScope } from "../../items/access.ts";
import { type Item, listItems } from "../../items/store.ts";
import { spaceProfileRecords } from "../../sources/profiles.ts";
import { addressOf } from "./address.ts";
import { recordHref, recordLabel } from "./record.ts";
import { resolveAddress } from "./resolve.ts";

type Kind = "profiles" | "lines";
const label = { person: "人物画像", chat: "群聊画像", line: "工作线" };
type Audience = { app: ToolContext["app"]; readers: readonly string[]; spaces?: readonly string[]; /** 访客只看共享空间里的。 */ guest?: boolean };

/** 一份画像或一条工作线。`about` 是工作线的说明。 */
type SharedRecord = { space: string; key: string; title: string; type: keyof typeof label; href: string; about: string; facts: Awaited<ReturnType<typeof spaceProfileRecords>>[number]["facts"] };

/** 只列当前有权读的空间记录。地址解析也走这里，不凭名称或地址后缀直接打开。 */
export async function visibleRecords({ app, readers, spaces, guest }: Audience, kind: Kind, tag?: string): Promise<SharedRecord[]> {
  return dbTurn(async () => {
    if (!readers.length || readers.some(id => !id) || guest && !spaces?.length) return [];
    const scope = (await all<{ id: string; kind: string }>(app.db, "select id, kind from spaces where kind <> 'worktree'"))
      .filter(s => (!spaces || spaces.includes(s.id)) && (!guest || s.kind !== "personal")).map(s => s.id);
    if (!scope.length) return [];
    if (kind === "profiles") return (await spaceProfileRecords(app, readers, scope, { tag })).map(r => ({
      space: r.space, key: r.subject, type: r.type, title: recordLabel(r.title) || label[r.type], href: recordHref(r.space, "profiles", r.title, r.subject), about: "",
      facts: r.facts.map(f => ({ ...f, topic: f.topic && recordLabel(f.topic), text: recordLabel(f.text) })),
    }));
    if (!contextActive("items") || !contextActive("lines")) return [];
    const hidden = new Set((await all<{ ref: string }>(app.db,
      "select ref from erasure_items where kind='item' and state in ('rewrite','masked','hidden')")).map(r => r.ref));
    let common: Item[] | undefined;
    for (const reader of readers) {
      const mine = await listItems(app, { ...await itemScope(app, reader, scope), kind: "line", status: "active", openClasses: true, limit: Number.MAX_SAFE_INTEGER });
      const before = common && new Set(common.map(i => i.id));
      common = mine.filter(i => i.visibility !== "private" && !hidden.has(i.id) && (!before || before.has(i.id)));
      if (!common.length) return [];
    }
    return (common ?? []).map(i => ({
      space: i.spaceId, key: i.id, type: "line", title: recordLabel(i.title) || label.line, href: recordHref(i.spaceId, "lines", i.title, i.id), about: recordLabel(i.detail), facts: [],
    }));
  });
}

/** 这一轮在替外面来的人办事：只读共享空间里的记录，没有成员自己的东西。 */
export const recordGuest = (ctx: ToolContext) => ctx.role === "guest" || ctx.role === "gatekeeper" || ctx.commandHomeUser === null;

/** 阅读入口仅解释对应种类的链接。读者和运行范围取自工具上下文，不能由链接指定。 */
export async function recordTarget(ctx: ToolContext, raw: string, kind: Kind) {
  if (!raw.startsWith("omem:")) return;
  const address = addressOf(raw);
  const missing = () => new HttpError(404, "记录不存在或当前不可读");
  if (ctx.view || ctx.sourceSpaces || address?.kind !== kind || kind === "lines" && ctx.itemDiscoverySpaces && !ctx.itemDiscoverySpaces.includes(address.space))
    throw missing();
  if (recordGuest(ctx) && (!ctx.spaces?.includes(address.space) || !ctx.tools ||
      !await one(ctx.app.db, "select id from spaces where id=? and kind <> 'personal'", address.space))) throw missing();
  const result = await resolveAddress(ctx.app, address, readersFor(ctx), ctx.spaces);
  if (result?.type !== "line" && result?.type !== "profile") throw missing();
  return result;
}
