import { seqFind, seqSome } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { all } from "../../../core/db.ts";
import { HttpError, json } from "../../../core/util.ts";
import { extensions } from "../../../kernel/modules/extension-points.ts";
import { pluginObjectKinds } from "../../../kernel/modules/plugins/catalog/objects.ts";
import { tierLists } from "../../../kernel/modules/plugins/hooks/process-hooks.ts";
import type { Tier } from "./schema.ts";
import { trackingOf } from "./settings.ts";

/** 需求分几级（docs/v2/loops/team-tracking.md 3.1）：团队改过的，插件给的，内置的，按这个先后。 */

declare module "../../../kernel/modules/extension-points.ts" {
  interface ExtensionPoints {
    /** 这个空间有没有这份流程能用（loops/flows）：团队的级别只能选现有的，别的空间自己的流程不算。 */
    tierFlowExists: (app: App, id: string, spaceId: string) => boolean | Promise<boolean>;
    /** 一件事项的级别变了（loops/flows）：在走的流程按新级别增减，没有流程的看团队开没开自动开始。 */
    tierChanged: (app: App, itemId: string) => void;
  }
}

/** 没有插件时用的三级，团队复制后随便改。 */
export const BUILTIN_TIERS: readonly Tier[] = [
  { id: "tweak", label: "小改动", hint: "改动集中在一处，开发一天左右能写完。比如改文案、换链接、调上限、修一个报错、加一个入口或一个埋点", flow: "delivery", split: "none", create: [], confirm: "requester", follow: "light" },
  { id: "normal", label: "常规需求", hint: "开发要两三天到两周，一次上线做完。要先定方案，再开发、测试", flow: "delivery", split: "stages", create: [], confirm: "requester", follow: "normal" },
  { id: "project", label: "大需求", hint: "开发要两周以上，得拆成几件分别做，或者分几次上线", flow: "delivery", split: "line", create: [], confirm: "both", follow: "full" },
];

/** 用得上这个空间的插件清单：没声明空间的插件哪里都算，声明了的只在它自己的空间。 */
export const tierListsFor = (spaceId: string) => [...tierLists].filter(([, e]) => !e.spaces.length || e.spaces.includes(spaceId));

export async function requireFlows(app: App, spaceId: string, tiers: readonly Tier[]) {
  const missing = await seqFind(tiers, async (t) => !await seqSome(extensions("tierFlowExists"), async (has) => await has(app, t.flow, spaceId)));
  if (missing) throw new HttpError(400, `级别「${missing.label}」选的流程 ${missing.flow} 不存在`, { tier: missing.id });
}

/** 这个空间现在用哪份清单、来自哪里。别处要清单都经这里。 */
export async function tiersOf(app: App, spaceId: string) {
  const { tiers, tierList } = await trackingOf(app, spaceId);
  const found = tierListsFor(spaceId);
  // 选中的那份插件清单；团队改过以后，它的 classify 仍然用。
  const chosen = found.find(([key]) => key === tierList) ?? found[0];
  return {
    from: tiers ? "team" as const : chosen ? "plugin" as const : "builtin" as const,
    list: chosen?.[0] ?? null,
    lists: found.map(([key, e]) => ({ key, label: e.def.label })),
    tiers: tiers ?? (chosen ? chosen[1].def.tiers as Tier[] : [...BUILTIN_TIERS]),
    plugin: chosen?.[1] ?? null,
  };
}
export type Levels = Awaited<ReturnType<typeof tiersOf>>;
/** 设置页看的：不带插件的代码，加上有哪几种单子、插件能不能替人建（`kinds`）、固定条件能看单子上的哪些字段（`fields`）。 */
export async function levelsView(app: App, spaceId: string) {
  const { plugin: _, ...view } = await tiersOf(app, spaceId);
  const tickets = await all<{ fields: string }>(app.db, `select distinct o.fields from items i join external_item_links l on l.item_id=i.id
    join item_materials m on m.item_id=i.id and m.kind='object' join flow_objects o on o.id=m.ref and o.key=l.external_key where i.space_id=?`, spaceId);
  return {
    ...view, kinds: pluginObjectKinds().map((k) => ({ kind: k.kind, label: k.label, create: !!k.create })),
    fields: [...new Set(tickets.flatMap((t) => json<{ label: string }[]>(t.fields, []).map((f) => f.label)))],
  };
}
