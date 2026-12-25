import type { App } from "../../../core/app.ts";
import { all, run } from "../../../core/db.ts";
import { zonedParts } from "../../../core/util.ts";
import type { Slot } from "../../modules/context-types.ts";

/** 每个非空块记一次。条数只加已知值，缺条数的块另计。 */
export async function observeInjectionRender(app: App, injection: string, slot: Slot, chars: number, items?: number) {
  const day = zonedParts(Date.now(), app.config.timezone).date;
  await run(app.db, `insert into injection_renders(day, injection, slot, blocks, chars, items, blocks_without_items)
    values(?, ?, ?, 1, ?, ?, ?)
    on conflict(day, injection, slot) do update set
      blocks = injection_renders.blocks + 1,
      chars = injection_renders.chars + excluded.chars,
      items = injection_renders.items + excluded.items,
      blocks_without_items = injection_renders.blocks_without_items + excluded.blocks_without_items`,
    day, injection, slot, chars, items ?? 0, items === undefined ? 1 : 0);
}

/** 按实例日期取首尾两天在内的合计，同一注入的各槽合在一起。 */
export async function injectionObservability(app: App, from: string, to: string) {
  return all<{ injection: string; blocks: number; chars: number; items: number; blocksWithoutItems: number }>(app.db,
    `select injection, sum(blocks) as blocks, sum(chars) as chars, sum(items) as items,
       sum(blocks_without_items) as "blocksWithoutItems"
     from injection_renders where day >= ? and day <= ?
     group by injection order by chars desc, injection`, from, to);
}
