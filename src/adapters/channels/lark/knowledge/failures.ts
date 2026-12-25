import type { App } from "../../../../core/app.ts";
import { all, stmt } from "../../../../core/db.ts";
import { HttpError, now } from "../../../../core/util.ts";
import { FAILURE_KINDS, crawlBusy, failureKind, getCrawl, markCrawlTracked, requeueCrawl, type FailureKind, type WikiCrawl } from "../docs/lark-wiki.ts";
import { mustKb } from "./bases.ts";
import { ensureCrawl, readable } from "./reading.ts";

// ---- pages that could not be read --------------------------------------------------------------
export const FAILURE_LABELS: Record<FailureKind, string> = {
  login: "当时飞书登录失效或缺授权",
  permission: "你没有阅读权限",
  unsupported: "旧版文档，读不了",
  gone: "页面已经不在了",
  network: "网络中断",
  unknown: "之前没读到，当时没记下原因",
  other: "其他原因",
};
/** Trying again changes nothing for these until something else does (the page is converted, restored). */
const NO_RETRY: FailureKind[] = ["unsupported", "gone"];

type FailureRow = { space_id: string; url: string; part: string; kb_id: string | null; token: string | null; title: string; kind: string; error: string; tries: number; at: string; retry_at: string | null };

/** Per knowledge base: how many pages are still unread after a failure, by reason; how many of them are queued again, and how many a retry could still queue. */
export async function failureCounts(app: App) {
  const out = new Map<string, { total: number; queued: number; retryable: number; kinds: Partial<Record<FailureKind, number>> }>();
  for (const r of await all<{ kb: string; kind: string; n: number; q: number }>(app.db,
    "select f.kb_id kb, f.kind, count(*) n, sum(f.retry_at is not null) q from lark_kb_failures f join wiki_spaces w on w.id = f.kb_id and w.target_space = f.space_id where f.part = 'page' group by 1, 2")) {
    const c = out.get(r.kb) ?? { total: 0, queued: 0, retryable: 0, kinds: {} };
    c.total += r.n;
    c.queued += r.q;
    if (!NO_RETRY.includes(r.kind as FailureKind)) c.retryable += r.n - r.q;
    c.kinds[r.kind as FailureKind] = r.n;
    out.set(r.kb, c);
  }
  return out;
}

/** The pages of a knowledge base that could not be read: counts by reason, and the latest `limit` with what Feishu said. */
export async function listFailures(app: App, id: string, opts: { limit?: number } = {}) {
  const kb = await mustKb(app, id);
  const where = "kb_id = ? and space_id = ? and part = 'page'";
  const args = [id, kb.targetSpace ?? ""];
  const kinds = (await all<{ kind: string; n: number }>(app.db, `select kind, count(*) n from lark_kb_failures where ${where} group by 1 order by n desc`, ...args))
    .map((r) => ({ kind: r.kind as FailureKind, label: FAILURE_LABELS[r.kind as FailureKind] ?? r.kind, count: r.n, retry: !NO_RETRY.includes(r.kind as FailureKind) }));
  const rows = (await all<FailureRow>(app.db, `select * from lark_kb_failures where ${where} order by at desc limit ?`, ...args, Math.max(1, Math.min(1000, opts.limit ?? 200))))
    .map((r) => ({ url: r.url, title: r.title, kind: r.kind as FailureKind, error: r.error, tries: r.tries, at: r.at, queued: !!r.retry_at }));
  return { kb: id, total: kinds.reduce((n, k) => n + k.count, 0), kinds, rows };
}

/**
 * Put failed pages back at the head of their knowledge base's queue: they are read with its next
 * batches. `kinds`: only these reasons (by default every reason a second try can change). One
 * knowledge base, or every mapped one; one being read right now is left for later and named.
 */
export async function retryFailures(app: App, opts: { kb?: string; kinds?: FailureKind[] } = {}) {
  const kinds = opts.kinds?.length ? opts.kinds : FAILURE_KINDS.filter((k) => !NO_RETRY.includes(k));
  const out = { requeued: 0, kbs: [] as { kb: string; name: string; requeued: number }[], busy: [] as string[], errors: [] as string[] };
  const targets = (await readable(app)).filter((k) => (opts.kb ? k.id === opts.kb : true));
  if (opts.kb && !targets.length) throw new HttpError(409, "这个知识库还没有归入空间");
  for (const kb of targets) {
    const rows = await all<FailureRow>(app.db,
      `select * from lark_kb_failures where kb_id = ? and space_id = ? and retry_at is null and kind in (${kinds.map(() => "?").join(",")}) order by at`, kb.id, kb.targetSpace!, ...kinds);
    if (!rows.length) continue;
    try {
      const c = await ensureCrawl(app, kb);
      const nodes = new Map((await all<{ token: string; wiki_space_id: string | null; parent_token: string | null; title: string; obj_token: string | null; obj_type: string | null; node_type: string | null; has_child: number | null }>(app.db,
        "select token, wiki_space_id, parent_token, title, obj_token, obj_type, node_type, has_child from wiki_nodes where wiki_space_id = ?", kb.id)).map((n) => [n.token, n]));
      const urls = [...new Set(rows.map((r) => r.url))];
      const n = await requeueCrawl(app, c.id, urls.map((url) => {
        const row = rows.find((r) => r.url === url)!;
        const node = row.token ? nodes.get(row.token) : undefined;
        return {
          url,
          title: row.title || node?.title,
          // The node as the listing gave it saves a lookup; a row without one is looked up when read.
          node: node?.obj_type ? { spaceId: kb.id, nodeToken: node.token, objToken: node.obj_token ?? "", objType: node.obj_type, nodeType: node.node_type ?? "origin", parentNodeToken: node.parent_token ?? undefined, title: node.title, hasChild: !!node.has_child } : undefined,
        };
      }));
      const at = now();
      const mark = stmt(app.db, "update lark_kb_failures set retry_at = ? where space_id = ? and url = ? and part = ?");
      for (const r of rows) await mark.run(at, r.space_id, r.url, r.part);
      out.requeued += rows.length;
      out.kbs.push({ kb: kb.id, name: kb.name, requeued: Math.max(n, urls.length) });
    } catch (e) {
      if (e instanceof HttpError && e.status === 409 && /正在读/.test(e.message)) out.busy.push(kb.name);
      else out.errors.push(`《${kb.name}》：${(e as Error).message.slice(0, 200)}`);
      if (opts.kb) throw e;
    }
  }
  return out;
}

/**
 * Crawls from before failed pages were kept one by one: the pages their walk passed (seen), that are
 * no longer queued and that the space still lacks, are the ones that failed. Each gets a row — with
 * the reason when the crawl's own error list still names the page — so they can be seen and tried
 * again. Once per crawl (`tracked`).
 */
export async function backfillFailures(app: App) {
  let added = 0;
  for (const kb of await readable(app)) {
    if (!kb.crawlId) continue;
    let c: WikiCrawl;
    try {
      c = await getCrawl(app, kb.crawlId);
    } catch {
      continue;
    }
    if (c.tracked || crawlBusy(c.id) || c.spaceId !== kb.targetSpace) continue;
    if (c.failed > 0) {
      let origin: string;
      try {
        origin = new URL(c.root).origin;
      } catch {
        continue;
      }
      const queued = new Set(c.queue.map((e) => e.url));
      const seen = new Set(c.seen);
      // "标题：飞书说了什么" (a line without a title is the reason the crawl paused, not a page's).
      const said = new Map<string, string>();
      for (const e of c.errors) {
        const i = e.indexOf("：");
        if (i > 0 && !/^飞书 CLI/.test(e)) said.set(e.slice(0, i), e.slice(i + 1));
      }
      const ins = stmt(app.db, "insert or ignore into lark_kb_failures(space_id, url, part, kb_id, crawl_id, token, title, kind, error, tries, at) values(?,?,'page',?,?,?,?,?,?,1,?)");
      for (const n of await all<{ token: string; title: string }>(app.db, "select token, title from wiki_nodes where wiki_space_id = ? and source_id is null and obj_type in ('docx', 'doc')", kb.id)) {
        const url = `${origin}/wiki/${n.token}`;
        if (!seen.has(url) || queued.has(url)) continue;
        const error = said.get(n.title) ?? "";
        added += Number((await ins.run(c.spaceId, url, kb.id, c.id, n.token, n.title, error ? failureKind(error) : "unknown", error, c.updatedAt)).changes);
      }
    }
    await markCrawlTracked(app, c.id);
  }
  return added;
}
