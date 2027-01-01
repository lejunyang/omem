import type { App } from "../../../../core/app.ts";
import { all, one, run, withinTx } from "../../../../core/db.ts";
import { notifyHost, notifyHostRecurring, recurringOf } from "../../../../kernel/asks/notify.ts";
import { json, now, truncate } from "../../../../core/util.ts";
import { accessibleSpaces, activeUser, findUser, OWNER } from "../../../../core/users.ts";
import { usableFeatures } from "../../../../kernel/identity/connections/connections.ts";
import { asLarkUser } from "../auth/lark-user.ts";
import { findConnection } from "../../../../kernel/identity/vault.ts";
import { sourceText, upsertSource, type UpsertResult } from "../../../../context/sources/store.ts";
import { LeftOut, type CaptureFilter } from "../../../../kernel/identity/capture/rules.ts";
import { MaterialHeld } from "../../../../kernel/identity/capture/screen.ts";
import { hostAccount, personalSpaceOwner } from "../../../../kernel/identity/space-jobs.ts";
import { catalogSourceChanged } from "../../../../context/sources/catalog.ts";
import { sourceRoute } from "../../../../context/sources/intake/archive.ts";
import { materialIntake } from "../../../../kernel/identity/capture/arriving.ts";
import { kbHomeFor, noteKbRoute, pinned, type KbHome } from "../../../../context/sources/intake/kb-home.ts";
import { larkActing } from "../lark-cli.ts";
import { type LarkDocMeta, normalizeDocUrl, fetchDoc, label, type Ctx, localize } from "./content.ts";
import { newMediaCost, noteMediaCost } from "./media.ts";
import { docLinks, childPages, findLarkDoc, rewriteDocUrls, rewriteLinks } from "./links.ts";
import type { WikiCrawl, WikiNode } from "./lark-wiki.ts";
import { larkConfig } from "../module/config.ts";

export const MISSING_PREFIX = "lark_doc_missing:reader:";
export const UNATTRIBUTED_MISSING_KEY = "lark_doc_missing:unattributed";

export type LarkDocResult = UpsertResult & {
  /** Linked docs that were created or changed (to be understood as well). */
  related: string[];
  /** Linked docs that could not be read. */
  missing: { url: string; title: string; error: string }[];
};

// ---- import ----------------------------------------------------------------------------
type ImportOpts = {
  /** How many levels of linked docs to import (default `lark.capture.docLinkDepth`; 0 = none). */
  depth?: number;
  /** Docs being imported further up this chain (a link back to one of them is not followed). */
  chain?: Set<string>;
  /** Unreadable docs first seen in the owner's import chain, for one summary. */
  unreadable?: Missing[];
  /** A linked doc read within this many ms is not read again. */
  freshMs?: number;
  /** Automatic collection may follow a previously moved original. */
  archive?: boolean;
  /** Re-process even when the revision did not change (e.g. to fetch media for old copies). */
  force?: boolean;
  /** A wiki page's child nodes count as its links (default); a crawl queues them itself. */
  wikiChildren?: boolean;
  /** Automatic capture: what the person said about their documents (lark-doc-filter.ts docRules). One left out is not read or followed, one left out for what it says is not stored (LeftOut). */
  skip?: CaptureFilter["skip"];
  scope?: CaptureFilter["scope"];
  judge?: CaptureFilter["judge"];
  /** Docs this whole import may still read (`docMaxPerImport`), shared down the chain. */
  budget?: { left: number };
};

async function readWikiMetadata(app: App, url: string, previous: Partial<LarkDocMeta> = {}) {
  const empty = { wikiSpaceName: undefined, wikiParentTitle: undefined, wikiPath: undefined, wikiMetadataCheckedAt: new Date().toISOString(), wikiMetadataError: undefined };
  try {
    const wiki = await import("./lark-wiki.ts");
    const location = await wiki.wikiLocation(app, url);
    const node = location.node;
    // The node and every ancestor read on the way go into the tree (sources/catalog.ts).
    if (node) await wiki.recordWikiNodes(app, [node, ...(location.ancestors ?? [])], { spaceName: location.spaceName, error: location.errors.find((e) => /上级|层级|权限|permission/i.test(e)) ?? null });
    return { node, meta: { ...empty, wikiSpaceId: node?.spaceId || undefined, wikiNodeToken: node?.nodeToken || undefined, wikiParentNodeToken: node?.parentNodeToken || undefined,
      wikiSpaceName: location.spaceName, wikiParentTitle: location.parentTitle, wikiPath: location.path, wikiMetadataError: location.errors.join("；") || undefined } };
  } catch (e) {
    const error = (e as Error).message;
    console.warn(`[omem] 读取飞书知识库目录失败 ${url}：${error}`);
    return { node: null, meta: { ...empty, wikiSpaceId: previous.wikiSpaceId, wikiNodeToken: previous.wikiNodeToken, wikiParentNodeToken: previous.wikiParentNodeToken, wikiMetadataError: error } };
  }
}

/** The omem copy of a knowledge-base node (a /wiki/ copy is preferred over a /docx/ one of the same doc). */
async function linkWikiSource(app: App, token: string, id: string) {
  if (!token) return;
  await run(app.db, `update wiki_nodes set source_id = ? where token = ? and (source_id is null or source_id = ? or not exists (select 1 from sources where id = wiki_nodes.source_id and deleted_at is null)
    or (select uri from sources where id = ?) like '%/wiki/%')`, id, token, id, id);
}

/** Refresh directory names only: never download media, follow linked documents or rewrite evidence. */
export async function refreshLarkWikiLocation(app: App, id: string) {
  const row = await one<{ uri: string; meta: string }>(app.db, "select uri,meta from sources where id=? and kind='doc' and deleted_at is null", id);
  if (!row) throw new Error("文档不存在");
  const previous = json<Partial<LarkDocMeta>>(row.meta, {});
  const { url } = normalizeDocUrl(previous.url ?? row.uri);
  const { meta, node } = await readWikiMetadata(app, url, previous);
  const current = await one<{ meta: string }>(app.db, "select meta from sources where id=? and uri=? and deleted_at is null", id, row.uri);
  if (!current) throw new Error("文档已变化，请重新读取目录");
  await run(app.db, "update sources set meta=? where id=?", JSON.stringify({ ...json(current.meta, {}), ...meta }), id);
  // Its place in the knowledge base is in meta, written without an event: the trees take it (sources/catalog.ts).
  await catalogSourceChanged(app, id);
  if (node) await linkWikiSource(app, node.nodeToken, id);
  if (meta.wikiMetadataError) throw new Error(meta.wikiMetadataError);
  return meta;
}

/** A split directory keeps its own originals. Check only the requested space and the same
 * accessible directory that an import would use, never every copy of this document. */
export async function wikiPageCaptured(app: App, crawl: Pick<WikiCrawl, "spaceId" | "wikiSpaceId">, url: string, node: WikiNode) {
  const hasCopy = async (space: string) => !!(await findLarkDoc(app, space, url)
    ?? (node.objToken ? await findLarkDoc(app, space, `${new URL(url).origin}/docx/${node.objToken}`) : undefined));
  if (await hasCopy(crawl.spaceId)) return true;
  if (!crawl.wikiSpaceId || node.spaceId !== crawl.wikiSpaceId || node.nodeType === "shortcut") return false;
  const home = await kbHomeFor(app, {
    wikiSpaceId: node.spaceId, wikiNodeToken: node.nodeToken, wikiParentNodeToken: node.parentNodeToken,
  }, crawl.spaceId, larkActing()?.userId);
  return !!home?.dir && home.space !== crawl.spaceId && await hasCopy(home.space);
}

export async function importLarkDocument(app: App, spaceId: string, input: string, opts: ImportOpts = {}): Promise<LarkDocResult> {
  const cfg = larkConfig(app).capture;
  const given = opts.depth ?? cfg.docLinkDepth;
  const { url, origin, token, type } = normalizeDocUrl(input);
  const chain = new Set(opts.chain ?? []).add(url), reader = larkActing()?.userId ?? (await hostAccount(app)).userId;
  const unreadable = opts.unreadable ?? [];
  const budget = opts.budget ?? { left: cfg.docMaxPerImport };
  let existing = await findLarkDoc(app, spaceId, url, !!opts.archive);
  let prev = json<Partial<LarkDocMeta>>(existing?.meta, {});
  const doc = await fetchDoc(url);
  const read = { title: doc.title, text: doc.content };
  const left = await opts.skip?.(url, read);
  if (left) throw new LeftOut(left);
  const said = await opts.scope?.(url, read);
  const { node: wiki, meta: wikiMeta } = await readWikiMetadata(app, url, prev);
  // One copy per document (sources/duplicates.ts): a knowledge-base page is kept under its /wiki/ link,
  // whichever link came first — a docx link finds the wiki copy, a wiki link finds an older docx copy.
  const wikiUrl = wiki?.nodeToken && wiki.nodeType !== "shortcut" ? `${origin}/wiki/${wiki.nodeToken}` : null;
  // A knowledge-base document lives where its knowledge base (or its directory) is filed, whichever
  // space asked for it — a link followed from a document of another space, a link in a chat
  // (sources/kb-home.ts). A copy the owner moved by hand stays where they put it.
  const asked = spaceId;
  const home = await kbHomeFor(app, wikiMeta, spaceId, larkActing()?.userId);
  let redirected: KbHome | null = null;
  // Unless whoever it is captured for said it stays with them.
  if (home && home.space !== spaceId && said !== "mine" && said !== "private") {
    const here = existing ?? (wikiUrl ? await findLarkDoc(app, spaceId, wikiUrl, !!opts.archive) : undefined);
    const hereSpace = here ? (await one<{ space_id: string }>(app.db, "select space_id from sources where id = ?", here.id))?.space_id : null;
    if (!(here && hereSpace !== home.space && pinned(await sourceRoute(app, here.id)))) {
      const there = hereSpace === home.space ? here
        : await findLarkDoc(app, home.space, url)
          ?? (wikiUrl ? await findLarkDoc(app, home.space, wikiUrl) : undefined)
          ?? (doc.documentId ? await findLarkDoc(app, home.space, `${origin}/docx/${doc.documentId}`) : undefined);
      // No copy at home yet: the one here moves there (a copy at home takes over; the stray one is merged by the nightly pass).
      const filed = !there && here ? await materialIntake().file(app, here.id, home.space, home.why, "binding") : undefined;
      existing = there ?? (filed ? await findLarkDoc(app, home.space, filed.uri) : undefined);
      prev = json<Partial<LarkDocMeta>>(existing?.meta, {});
      spaceId = home.space;
      redirected = home;
    }
  }
  if (!existing && wikiUrl) {
    existing = await findLarkDoc(app, spaceId, wikiUrl, !!opts.archive)
      ?? (doc.documentId ? await findLarkDoc(app, spaceId, `${origin}/docx/${doc.documentId}`, !!opts.archive) : undefined);
    prev = json<Partial<LarkDocMeta>>(existing?.meta, {});
  }
  // Reached by several routes (given directly and as someone's link): the deepest reach wins.
  const depth = Math.max(given, prev.depth ?? -1);
  let uri = existing ? ((await one<{ uri: string }>(app.db, "select uri from sources where id = ?", existing.id))?.uri ?? url) : (wikiUrl ?? url);
  if (existing && wikiUrl && uri.includes("/docx/") && !await one(app.db, "select 1 from sources where space_id = (select space_id from sources where id = ?) and uri = ?", existing.id, wikiUrl)) {
    await run(app.db, "update sources set uri = ? where id = ?", wikiUrl, existing.id);
    uri = wikiUrl;
  }
  const fetchedAt = new Date().toISOString();
  // Refresh routing metadata even when the document body has not changed.
  const deeper = given > (prev.depth ?? -1);
  if (existing && !opts.force && !deeper && prev.revision && prev.revision === doc.revision && prev.media && !Object.keys(prev.missing ?? {}).length) {
    const meta = { ...prev, ...wikiMeta, fetchedAt, depth, ...(uri === wikiUrl ? { url: wikiUrl } : {}) };
    if (opts.archive) await materialIntake().bringIn(app, { archive: true, spaceId, kind: "doc", uri, title: existing.title, text: await sourceText(app, existing.id), meta }, { userId: reader });
    await run(app.db, "update sources set meta = ? where id = ?", JSON.stringify(meta), existing.id);
    if (meta.perReader && !larkActing()?.ruleId) await materialIntake().recordDirectLines(app, existing.id, reader, doc);
    // The address and the knowledge-base place may have changed without an event: the trees take them.
    await catalogSourceChanged(app, existing.id);
    if (wiki) await linkWikiSource(app, wiki.nodeToken, existing.id);
    if (redirected) await noteKbRoute(app, existing.id, asked, uri, redirected);
    return { id: existing.id, status: "unchanged", related: [], missing: [] };
  }

  const ctx: Ctx = { app, origin, docUrl: url, media: { ...(prev.media ?? {}) }, used: new Set(), maxBytes: cfg.docMediaMaxMB * 1024 * 1024, tried: new Set(), embeds: 0, cost: newMediaCost() };
  const localizing = Date.now();
  let text = await localize(ctx, doc.content);
  noteMediaCost(`${doc.title || "（无标题）"}（${url}）`, Date.now() - localizing, ctx.cost!);

  const related: string[] = [];
  const missing: LarkDocResult["missing"] = [];
  const nestedMissing: LarkDocResult["missing"] = [];
  const local = new Map<string, { id: string; title: string }>();
  const links = docLinks(text, origin, url);
  // Child pages of a wiki page, as links of the same level; those the text does not link get a list at the end.
  const children = type === "wiki" && depth > 0 && opts.wikiChildren !== false && cfg.docWikiChildren > 0 ? await childPages(app, url, origin, cfg.docWikiChildren, wiki) : [];
  const listed = children.filter((c) => !links.has(c.url));
  if (listed.length) text += `\n\n---\n\n**知识库子页面**\n\n${listed.map((c) => `- [${label(c.title) || "子页面"}](${c.url})`).join("\n")}\n`;
  for (const c of listed) links.set(c.url, c);
  let followed = 0;
  const childUrls = new Set(children.map((c) => c.url));
  for (const link of links.values()) {
    // A linked document may live in its knowledge base's space: found through where it was asked for.
    const have = await findLarkDoc(app, spaceId, link.url, true);
    const fresh = have && Date.now() - Date.parse(have.updated_at) < (opts.freshMs ?? 86400_000);
    if (have && (fresh || depth <= 0)) {
      local.set(link.url, { id: have.id, title: have.title });
      continue;
    }
    // A link back up the chain is filled in once that doc is saved (see below).
    if (depth <= 0 || chain.has(link.url) || budget.left <= 0) continue;
    // Children have their own cap (docWikiChildren, applied when listing them); links share docMaxLinked.
    if (!childUrls.has(link.url) && followed++ >= cfg.docMaxLinked) continue;
    if (opts.skip && (await opts.skip(link.url).catch(() => null))) continue;
    budget.left--;
    try {
      const r = await importLarkDocument(app, spaceId, link.url, { depth: depth - 1, chain, unreadable, budget, archive: opts.archive, skip: opts.skip, scope: opts.scope, judge: opts.judge });
      const row = await one<{ title: string }>(app.db, "select title from sources where id = ?", r.id);
      local.set(link.url, { id: r.id, title: row?.title ?? link.title });
      if (r.status !== "unchanged") related.push(r.id);
      related.push(...r.related);
      nestedMissing.push(...r.missing);
    } catch (e) {
      if (e instanceof LeftOut || e instanceof MaterialHeld) continue;
      if (have) local.set(link.url, { id: have.id, title: have.title });
      else missing.push({ url: link.url, title: link.title, error: (e as Error).message.slice(0, 200) });
    }
  }
  text = rewriteLinks(text, origin, local);

  const keptMedia = Object.fromEntries(Object.entries(ctx.media).filter(([t]) => ctx.used.has(t)));
  const acting = larkActing();
  // Said by rules when it first comes in; afterwards it changes on the document itself.
  const captureScope = existing ? (prev.scopeBy ? undefined : prev.captureScope) : said && await personalSpaceOwner(app, spaceId) === (acting?.userId ?? (await hostAccount(app)).userId) ? said : undefined;
  const meta: LarkDocMeta = {
    ...wikiMeta,
    url: uri === wikiUrl ? wikiUrl : url,
    ...(prev.parentUrl || opts.chain?.size ? { parentUrl: prev.parentUrl ?? [...opts.chain!].at(-1) } : {}),
    via: "lark-cli",
    fetchedAt,
    depth,
    changedAt: prev.revision && prev.revision === doc.revision ? (prev.changedAt ?? fetchedAt) : fetchedAt,
    ...(prev.modifiedAt ? { modifiedAt: prev.modifiedAt } : {}),
    ...(prev.checkedAt ? { checkedAt: prev.checkedAt } : {}),
    revision: doc.revision,
    documentId: doc.documentId || undefined,
    token,
    media: keptMedia,
    // Who read it, and whether parts of other files are in it as that person saw them: then it is that
    // person's copy (sources/store.ts originKeyOf), never handed to someone else as theirs.
    capturedBy: acting?.userId ?? "owner",
    ...(acting?.ruleId ? { ruleCapture: true } : {}),
    ...(ctx.embeds ? { perReader: true } : {}),
    ...(captureScope ? { captureScope } : {}),
    ...(missing.length ? { missing: Object.fromEntries(missing.map((m) => [m.url, { title: m.title, error: m.error }])) } : {}),
  };
  // Someone else's capture of a document already kept in a shared space they read: one copy, and a note
  // that they can see it (docs/v2/kernel/multi-user.md, “采集前先查”). The same revision reads the same for everyone.
  if (acting && doc.documentId && !await one(app.db, "select 1 from sources where space_id = ? and uri = ?", spaceId, uri)) {
    const readable = await accessibleSpaces(app, acting.userId) ?? [];
    // A copy carrying other files as its reader saw them (perReader) has its own key: not reused here.
    const copy = (await all<{ id: string; space_id: string }>(app.db, "select id, space_id from sources where origin_key = ? and deleted_at is null and not exists (select 1 from source_routes r where r.source_id = sources.id and r.copy_of is not null)", `lark:doc:${doc.documentId}`)).find((c) => c.space_id !== spaceId && readable.includes(c.space_id) && !c.space_id.startsWith("personal"));
    if (copy) {
      await run(app.db, "insert into source_viewers(source_id,user_id,evidence,at) values(?,?,?,?) on conflict(source_id,user_id) do update set at = excluded.at", copy.id, acting.userId, "doc-import", now());
      return { id: copy.id, status: "unchanged" as const, related: [...new Set(related)], missing: [] };
    }
  }
  const r = await materialIntake().bringIn(app, { archive: opts.archive, spaceId, kind: "doc", uri, title: doc.title, text, meta }, { userId: reader, ...(opts.judge ? { judge: (seen, to) => opts.judge!(uri, seen, to) } : {}) });
  if (r.status === "unchanged") {
    await run(app.db, "update sources set meta = ? where id = ?", JSON.stringify({ ...meta, ...materialIntake().keptMarks((await one<{ meta: string }>(app.db, "select meta from sources where id = ?", r.id))?.meta ?? "") }), r.id);
    await catalogSourceChanged(app, r.id);
  }
  if (meta.perReader && !acting?.ruleId) await materialIntake().recordDirectLines(app, r.id, reader, doc);
  if (wiki) await linkWikiSource(app, wiki.nodeToken, r.id);
  // A sentence of theirs may have kept it with them instead.
  if (redirected && await one(app.db, "select 1 from sources where id = ? and space_id = ?", r.id, redirected.space)) await noteKbRoute(app, r.id, asked, uri, redirected);
  if (missing.length && !acting?.ruleId) {
    const fresh = await recordMissing(app, acting?.userId ?? OWNER, spaceId, r.id, doc.title, missing);
    if (!acting) unreadable.push(...fresh);
  }
  // Linked docs that link back were saved before this one existed.
  if (r.status === "created") for (const id of related) await relinkParent(app, id, url, r.id, doc.title);
  if (!opts.unreadable && unreadable.length) await tellUnreadable(app, `《${doc.title}》`, url, unreadable);
  const every = [...missing, ...nestedMissing].filter((m, i, list) => list.findIndex((x) => x.url === m.url) === i);
  return { ...r, related: [...new Set(related)], missing: every };
}

// ---- docs that could not be read --------------------------------------------------------
export type Missing = {
  url: string;
  title: string;
  error: string;
  spaceId: string;
  parents: string[];
  parentTitle?: string;
  since: string;
  tries: number;
  lastTry: number;
  /** No more automatic retries, or a legacy entry with no provable reader. */
  gaveUp?: "tries" | "owner" | "gone" | "reader";
};

/**
 * Failures that retrying cannot fix: the doc was deleted or does not exist, or the link is not a docx
 * (a sheet or bitable inside the wiki, an old-style /docs/ link lark-cli cannot read). Codes from lark-cli.
 */
export function isPermanent(error: string) {
  return /\b338000[23]\b|deleted|not found|Unsupported document type|unsupported --doc input/i.test(error);
}

export async function missingList(app: App, key: string): Promise<Missing[]> {
  return json((await one<{ value: string }>(app.db, "select value from kv where key = ?", key))?.value, []);
}
export async function saveMissing(app: App, key: string, list: Missing[]) {
  if (!list.length) await run(app.db, "delete from kv where key = ?", key);
  else await run(app.db, "insert into kv(key,value) values(?,?) on conflict(key) do update set value = excluded.value", key, JSON.stringify(list));
}

export async function missingQueues(app: App) {
  return all<{ key: string; value: string }>(app.db, "select key,value from kv where key glob ? or key = ?", MISSING_PREFIX + "*", UNATTRIBUTED_MISSING_KEY);
}

export async function missingDocs(app: App, opts: { all?: boolean } = {}) {
  return (await missingQueues(app)).flatMap((q) => json<Missing[]>(q.value, [])).filter((m) => opts.all || !m.gaveUp);
}

/** Stop retrying some (or all) unreadable docs; they stay Feishu links and are not reported again. */
export async function ignoreMissingDocs(app: App, urls: string[] | "all") {
  return withinTx(app.db, async () => {
    let n = 0;
    for (const q of await missingQueues(app)) {
      const list = json<Missing[]>(q.value, []);
      const matches = list.filter((m) => !m.gaveUp && (urls === "all" || urls.includes(m.url)));
      if (!matches.length) continue;
      for (const m of matches) m.gaveUp = "owner";
      await saveMissing(app, q.key, list);
      n += matches.length;
    }
    return n;
  });
}

/** Remember unreadable linked docs; returns the ones not known before (only those are reported). */
async function recordMissing(app: App, reader: string, spaceId: string, parentId: string, parentTitle: string, found: LarkDocResult["missing"]) {
  return withinTx(app.db, async () => {
    const key = MISSING_PREFIX + reader;
    const list = await missingList(app, key);
    const fresh: Missing[] = [];
    for (const f of found) {
      const m = list.find((x) => x.url === f.url && x.spaceId === spaceId);
      if (m) {
        if (!m.parents.includes(parentId)) m.parents.push(parentId);
        m.error = f.error;
        continue;
      }
      const gone = isPermanent(f.error);
      const added: Missing = { ...f, spaceId, parents: [parentId], parentTitle, since: now(), tries: 0, lastTry: Date.now(), ...(gone ? { gaveUp: "gone" as const } : {}) };
      list.push(added);
      if (!gone) fresh.push(added);
    }
    await saveMissing(app, key, list);
    return fresh;
  });
}

function retryNote(app: App) {
  const { docRetryHours, docRetryMax } = larkConfig(app).capture;
  return docRetryMax > 0
    ? `omem 会每 ${docRetryHours} 小时重试，最多 ${docRetryMax} 次。`
    : "自动重试已关闭。";
}

/** Why a doc could not be read, in a few words: the same long lark-cli error repeated per doc said nothing more. */
export function unreadableReason(error: string) {
  if (/3380004|no permission|lacks view|forbidden|permission denied|没有权限|无权限/i.test(error)) return "没有权限";
  if (/not ?found|deleted|已删除|不存在/i.test(error)) return "文档不存在或已删除";
  if (/network|transport|timeout|ECONN|EOF|调用失败|登录|token_missing|authorization/i.test(error)) return "读取失败（网络或 lark-cli 登录），会再试";
  return truncate(error.replace(/^飞书 CLI：/, ""), 60);
}

const DENIED = "没有权限";

/**
 * Linked docs that could not be read. What happened to each document is a record on the web only:
 * there is nothing for the owner to do about a network failure, a lost login has its own reminder,
 * and both are retried. Docs he has no permission for are the one kind he can act on (ask for access
 * in Feishu): those are told, all of a day's in one notification (tellDenied).
 */
export async function tellUnreadable(app: App, title: string, url: string | null, docs: Missing[]) {
  const shown = docs.slice(0, 30);
  // Grouped by reason, each doc one short line: a link and where it was linked from.
  const groups = new Map<string, Missing[]>();
  for (const f of shown) {
    const why = unreadableReason(f.error);
    groups.set(why, [...(groups.get(why) ?? []), f]);
  }
  const line = (f: Missing) => `- ${docLine(f, title)}`;
  const body = [...groups].map(([why, list]) => `${groups.size > 1 ? `**${why}**（${list.length} 篇）：` : `${why}：`}\n${list.map(line).join("\n")}`).join("\n\n");
  const apply = groups.has(DENIED) ? "如需阅读，可打开对应的飞书链接申请权限。" : "";
  await notifyHost(app, {
    title: `${title}：链接的飞书文档中有 ${docs.length} 篇读不到`,
    body: `${body}${docs.length > shown.length ? `\n- ……另有 ${docs.length - shown.length} 篇` : ""}\n\n${apply}${retryNote(app)}`,
    link: url,
    urgency: "silent",
  });
  const denied = docs.filter((f) => unreadableReason(f.error) === DENIED);
  if (denied.length) await tellDenied(app, denied);
}

const docLine = (f: Missing, under = "") => `[${(f.title || "无标题").replace(/[[\]]/g, "")}](${f.url})${f.parentTitle && !under.includes(f.parentTitle) ? `（在《${f.parentTitle}》里）` : ""}`;

const DENIED_CAUSE = "lark-docs:no-permission";
/** The day's list names this many; the rest are a count. */
const DENIED_LISTED = 20;

/**
 * Docs the owner has no permission to read, once a day: the first of the day waits for the next set
 * time of day (`later`), and more found within 24 hours become the newer state of that same
 * notification (notifyRecurring) with the whole list so far, instead of one message per parent document.
 */
async function tellDenied(app: App, fresh: Missing[]) {
  const since = (await recurringOf(app, DENIED_CAUSE, OWNER, 24))?.since ?? fresh.map((f) => f.since).sort()[0];
  // Everything still unread since the day's first: read from the queue, so one that was read meanwhile drops out.
  const waiting = (await missingList(app, MISSING_PREFIX + OWNER)).filter((m) => !m.gaveUp && m.since >= since && unreadableReason(m.error) === DENIED);
  const list = [...waiting, ...fresh.filter((f) => !waiting.some((w) => w.url === f.url && w.spaceId === f.spaceId))];
  const { docRetryHours, docRetryMax } = larkConfig(app).capture;
  const text = {
    title: `有 ${list.length} 篇链接的飞书文档没有权限读`,
    body: [
      `想读的打开链接申请权限${docRetryMax > 0 ? `，申请下来后 omem 会自己读进来（每 ${docRetryHours} 小时重试，最多 ${docRetryMax} 次）` : "，申请下来后让助手再读一次那篇文档（自动重试已关闭）"}；不需要的不用管。`,
      "",
      ...list.slice(0, DENIED_LISTED).map((f) => `- ${docLine(f)}`),
      ...(list.length > DENIED_LISTED ? [`- ……另有 ${list.length - DENIED_LISTED} 篇`] : []),
    ].join("\n"),
  };
  await notifyHostRecurring(app, DENIED_CAUSE, { ...text, urgency: "later", since }, { hours: 24, again: () => text });
}

export async function canReadAs(app: App, reader: string, spaceId: string) {
  if ((await accessibleSpaces(app, reader))?.includes(spaceId) === false) return false;
  if (reader === OWNER) return true;
  if (!activeUser(await findUser(app, reader))) return false;
  const connection = await findConnection(app, reader, "lark");
  return connection?.status === "active" && (await usableFeatures(app, connection)).includes("docs");
}

export function readAs<T>(app: App, reader: string, read: () => Promise<T>) {
  // Leave background owner reads outside a user run so the login reminder keeps its normal cadence.
  return reader === OWNER && !larkActing() ? read() : asLarkUser(app, reader, read);
}

export async function withLarkDocReader<T>(app: App, spaceId: string, meta: Pick<LarkDocMeta, "capturedBy" | "ruleCapture">, read: () => Promise<T>) {
  if (meta.ruleCapture) return null;
  const reader = meta.capturedBy ?? OWNER;
  if (await canReadAs(app, reader, spaceId)) return readAs(app, reader, read);
  return null;
}

export async function relinkParent(app: App, parentId: string, url: string, id: string, title: string) {
  const p = await one<{ space_id: string; uri: string; title: string; kind: string; text: string; meta: string; deleted_at: string | null }>(
    app.db,
    "select space_id, uri, title, kind, text, meta, deleted_at from sources where id = ?",
    parentId,
  );
  if (!p || p.deleted_at) return;
  const linked = rewriteDocUrls(p.text, new Map([[url, { id, title }]]));
  if (linked === p.text) return;
  const meta = json<LarkDocMeta>(p.meta, {} as LarkDocMeta);
  if (meta.missing) delete meta.missing[url];
  await upsertSource(app, { spaceId: p.space_id, kind: p.kind as "doc", uri: p.uri, title: p.title, text: linked, meta });
}
