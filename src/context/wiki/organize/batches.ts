/** 记录到页和提纲的修订，避免同一批保留项反复调用整理者。 */
import type { App } from "../../../core/app.ts";
import { one, setKv } from "../../../core/db.ts";
import { json, sha256 } from "../../../core/util.ts";
import type { Candidate, Inspection } from "./inspect.ts";

const key = (space: string) => "wiki-organized:" + space;
type Pass = { outline: string; seen: string[]; id: string };
export type Batch = {
  id: string; outline: string; pages: { slug: string; hash: string }[];
};

/** 大目录按主题连续给到同一轮，同名页优先放在一起。 */
export const ORGANIZE_BATCH = 96;
const collate = new Intl.Collator("zh-CN", { numeric: true });
export async function reviewed(app: App, space: string) {
  return json<Pass | null>((await one<{ value: string }>(app.db, "select value from kv where key=?", key(space)))?.value, null);
}
function remaining(scan: Inspection, prior: Pass | null) {
  const seen = new Set(prior?.outline === scan.outline ? prior.seen : []);
  return scan.all.filter(p => !seen.has(p.key));
}

export async function organizationDue(app: App, scan: Inspection) {
  const prior = await reviewed(app, scan.space);
  const open = remaining(scan, prior);
  if (!open.length) return 0;
  // 新提纲或已有整理记录时，按新增和变化的页复查。首次接手旧空间只在发现具体问题时启动。
  return prior || open.some(p => p.flags.length || p.guide && !p.slug.endsWith("/index")) ? open.length : 0;
}

export async function nextBatch(app: App, scan: Inspection, id: string, restart: boolean) {
  const prior = restart ? null : await reviewed(app, scan.space);
  const open = remaining(scan, prior);
  const duplicate = (p: Candidate) => p.flags.includes("duplicate");
  const order = (a: Candidate, b: Candidate) => Number(duplicate(b)) - Number(duplicate(a))
    || (duplicate(a) ? collate.compare(a.subject, b.subject) : 0)
    || collate.compare(a.parent, b.parent) || collate.compare(a.title, b.title) || collate.compare(a.slug, b.slug);
  // 正文先按主题归位，最后一批导读可以看到最终的结构。
  const kind = open.some(p => !p.guide) ? "pages" : "guides";
  const todo = open.filter(p => kind === "guides" ? p.guide : !p.guide).sort(order);
  const pages = todo.slice(0, ORGANIZE_BATCH);
  const boundary = todo[pages.length];
  if (boundary) {
    // 不为凑一批而把一组同名页或一个中小目录从中间分开。
    const i = pages.findIndex(p => duplicate(boundary) ? p.subject === boundary.subject :
      !duplicate(p) && p.parent === boundary.parent);
    if (i > 0 && (duplicate(boundary) || i >= ORGANIZE_BATCH / 2)) pages.splice(i);
  }
  const batch: Batch = { id, outline: scan.outline, pages: pages.map(({ slug, hash }) => ({ slug, hash })) };
  return { batch, pages, remaining: open.length };
}

/** 多批整理结束后，原来缺少落点的页可以参考最终目录。只复查同一轮仍在栏目外的少量旧页，不重跑整库。 */
export async function wrapUpBatch(app: App, scan: Inspection, id: string, locked: Set<string>) {
  const prior = await reviewed(app, scan.space);
  const seen = new Set(prior?.id === id && prior.outline === scan.outline ? prior.seen : []);
  const candidates = scan.all.filter(p => seen.has(p.key) && !locked.has(p.slug) && (p.guide
    ? !scan.under(p.parent) : p.flags.includes("misplaced") || p.flags.includes("unfiled")));
  const pages = candidates.length <= ORGANIZE_BATCH ? candidates : [];
  const batch: Batch = { id, outline: scan.outline, pages: pages.map(({ slug, hash }) => ({ slug, hash })) };
  return { batch, pages, remaining: pages.length };
}

/** 只承认本次实际交回的页。批内改链引起的修订一并跟随，别人之后再改仍会进入下一轮。 */
export async function recordReview(app: App, before: Inspection, after: Inspection, batch: Batch,
  targets: Map<string, string>, restart: boolean) {
  const prior = restart ? null : await reviewed(app, before.space);
  const previous = new Set(prior?.outline === before.outline ? prior.seen : []);
  const done = new Set(before.all.filter(p => previous.has(p.key)).map(p => p.slug));
  for (const [from, to] of targets) {
    done.delete(from);
    done.add(to);
  }
  const seen = after.all.filter(p => done.has(p.slug)).map(p => p.key);
  await setKv(app.db, key(before.space), JSON.stringify({ id: batch.id, outline: after.outline, seen } satisfies Pass));
  return after.all.length - seen.length;
}

/** 已知页可用作参考，不能把其余页当成本次可以修改的对象。 */
export function batchKey(batch: Batch) {
  return sha256(JSON.stringify([batch.outline, batch.id, batch.pages])).slice(0, 12);
}
