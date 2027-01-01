import { seqFilter } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { all, one } from "../../../core/db.ts";
import { activeUser, listUsers } from "../../../core/users.ts";
import { HttpError, json, sha256 } from "../../../core/util.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { keptHere, keptHereIds } from "../../../kernel/identity/visibility.ts";
import { hrefFor, hrefFrom, sourceRange, type PageBase } from "../../shared/addresses/address.ts";
import { changeHref, citationOf, evidence, markdownLinks, replaceLinks } from "../../shared/addresses/markdown.ts";
import { resolveAddress, sourceForReaders } from "../../shared/addresses/resolve.ts";
import { sourceAddress } from "../../shared/addresses/source.ts";

export async function promotionReaders(app: App, space: string) {
  const users = await seqFilter(await listUsers(app), async u => activeUser(u) && await can(app, u.id, "wiki.view", space));
  return users.map(u => u.id);
}

/** 团队版只能指向公开且所有目标读者都能打开的页面，包括准备合入的旧页。 */
export async function teamPage(app: App, base: PageBase, readers: string[]) {
  const page = await resolveAddress(app, { kind: "wiki", space: base.space, path: base.slug }, readers);
  if (page?.type !== "page") return null;
  const row = await one<{ created_at: string | null; hash: string }>(app.db,
    `select p.created_at,p.hash from pages p join spaces s on s.id=p.space_id
      where p.id=? and p.visibility='space' and s.kind not in ('personal','worktree')`, page.space + "/" + page.slug);
  return row ? { ...page, identity: row.created_at ?? row.hash } : null;
}

const invalid = () => new HttpError(422, "引用不属于目标空间公开材料，或地址无法核对，请改用目标空间的公开原件");

/** 按团队稿的最终位置解释相对链接。先确定实际目标，再冻结展示给审批人的正文。 */
export async function promotionLinks(app: App, body: string, base: PageBase, readers: string[]) {
  const links = markdownLinks(body, base);
  const changes = new Map<number, string>(), identities: string[] = [];
  const refs: string[] = [];
  for (const link of links) {
    const a = link.target;
    if (a?.kind === "wiki") {
      const page = await teamPage(app, { space: a.space, slug: a.path }, readers);
      if (!page) {
        const label = link.href.startsWith("wiki:") ? link.href.slice(5) : "所选页面";
        throw new HttpError(422, `链接 ${label} 的页面不存在，或目标空间中有用户看不到。请改用全体用户都能查看的页面`);
      }
      const href = hrefFrom({ ...a, space: page.space, path: page.slug }, base);
      // 页的内容可以更新。原路径被另一个页面占用时不能悄悄改指新页。
      identities.push(JSON.stringify([page.space, page.slug, page.identity]));
      changes.set(link.start, !link.destination && link.syntax === "link" ? "[查看页面](" + href + ")" : changeHref(link, href));
      continue;
    }
    if (a && !evidence(a)) throw invalid();
    const cite = citationOf(link);
    if (cite) {
      const fragment = a?.fragment ?? link.href.split("#")[1];
      if (!sourceRange(fragment)) throw invalid();
      const found = a ? await resolveAddress(app, a, readers, [base.space]) : null;
      const id = a ? found?.type === "source" ? found.id : null : cite.ref;
      if (!id) throw invalid();
      const source = await sourceForReaders(app, id, readers, [base.space]);
      if (!source || source.original.id !== id || source.original.visibility !== "space") throw invalid();
      const path = await sourceAddress(app, id);
      if (!path || path.space !== base.space) throw invalid();
      refs.push("src:" + id);
      identities.push(id);
      changes.set(link.start, changeHref(link, hrefFor({ ...path, fragment })));
      continue;
    }
    if (a || /^(?:wiki|omem|src):/i.test(link.href) ||
        !/^[a-z][a-z0-9+.-]*:/i.test(link.href) && /\.md(?:[?#]|$)/i.test(link.href)) throw invalid();
  }

  // 标题、图片、未解析的地址和引用式定义也会随团队版公开。只剔除已经核过的目标本身。
  const other = attachmentText(replaceLinks(body, links, link => changes.has(link.start) ? changeHref(link, "checked") : undefined));
  if (/(?:omem:\/\/|wiki:[^\s:]+:)/i.test(other)) throw invalid();
  refs.push(...[...other.matchAll(/(?:src|mem|msg):[\w-]+(?:#L\d+(?:-L\d+)?)?/g)].map(m => m[0]));
  await checkEvidence(app, base.space, refs);
  return { body: replaceLinks(body, links, link => changes.get(link.start)), version: sha256(JSON.stringify(identities)) };
}

/** Same evidence boundary as memory promotion: only ordinary destination evidence. */
export async function checkEvidence(app: App, spaceId: string, refs: string[]) {
  for (const ref of new Set(refs)) {
    const match = /^(src|mem):([\w-]+)(?:#L\d+(?:-L\d+)?)?$/.exec(ref);
    if (match) {
      const [, kind, id] = match;
      if (kind === "src") {
        const source = await one<{ meta: string }>(app.db,
          "select meta from sources where id=? and space_id=? and deleted_at is null and visibility='space'", id, spaceId);
        if (source && !json<{ perReader?: unknown }>(source.meta, {}).perReader && !await keptHere(app, id)) continue;
      } else {
        const memory = await one<{ space_id: string; user_id: string | null; agent: string | null }>(app.db,
          "select space_id,user_id,agent from memories where id=?", id);
        if (memory?.space_id === spaceId && memory.user_id === null && memory.agent === null) continue;
      }
    }
    throw new HttpError(422, `引用 ${ref} 不是目标空间的公开 src: 或共享 mem: 依据，请改用目标空间公开材料`);
  }
}

/** Every HTML named entity that can produce ASCII URI characters or whitespace.
 * Other named entities cannot form an ASCII stored-file name; keeping them makes it invalid.
 */
const URI_ENTITIES: Record<string, string> = {
  AMP: "&", amp: "&", apos: "'", ast: "*", bsol: "\\", colon: ":", comma: ",", commat: "@",
  DiacriticalGrave: "`", dollar: "$", equals: "=", excl: "!", fjlig: "fj", grave: "`", GT: ">", gt: ">",
  Hat: "^", lbrace: "{", lbrack: "[", lcub: "{", lowbar: "_", lpar: "(", lsqb: "[", LT: "<", lt: "<",
  midast: "*", NewLine: "\n", num: "#", percnt: "%", period: ".", plus: "+", quest: "?", QUOT: '"', quot: '"',
  rbrace: "}", rbrack: "]", rcub: "}", rpar: ")", rsqb: "]", semi: ";", sol: "/", Tab: "\t",
  UnderBar: "_", verbar: "|", vert: "|", VerticalLine: "|",
  emsp13: "\u2004", emsp14: "\u2005", emsp: "\u2003", ensp: "\u2002", hairsp: "\u200a",
  MediumSpace: "\u205f", nbsp: "\u00a0", NonBreakingSpace: "\u00a0", numsp: "\u2007", puncsp: "\u2008",
  ThickSpace: "\u205f\u200a", thinsp: "\u2009", ThinSpace: "\u2009", VeryThinSpace: "\u200a",
};

/** Only the checking copy changes. Bad percent runs stay intact and cannot hide good runs. */
function attachmentText(text: string) {
  for (let pass = 0; pass < 3; pass++) {
    const before = text;
    text = text.replace(/&#(?:x([\da-f]+)|(\d+));?|&([A-Za-z][A-Za-z\d]+);/gi, (raw, hex: string, decimal: string, name: string) => {
      if (name) return Object.hasOwn(URI_ENTITIES, name) ? URI_ENTITIES[name] : raw;
      const code = hex ? parseInt(hex, 16) : Number(decimal);
      return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : raw;
    }).replace(/(?:%[\da-f]{2})+/gi, raw => {
      try { return decodeURIComponent(raw); } catch {
        // Invalid UTF-8 must not hide adjacent ASCII address bytes such as %2F.
        return raw.replace(/%([0-7][\da-f])/gi, (_m, byte: string) => String.fromCharCode(parseInt(byte, 16)));
      }
    });
    if (text === before) break;
  }
  return text;
}

/** What the page renderer turns into a file request (web/src/lib/markdown.ts): stored files and run artifacts.
 * Scan every occurrence, including titles, attributes, reference definitions and code. A stored file's own name
 * (16 hex digits and an extension) written bare or under a relative or drive path is an attachment written the
 * wrong way: it would be a broken image on the team page. Any other relative path is left alone, since pages
 * about code are full of them (`./gradlew build`, `cd ../web`).
 */
const ATTACHMENT_ADDRESSES = [
  { type: "stored", pattern: /(?:omem-file|\/api\/files)[^\s"'<>`()[\],{}]*/g },
  { type: "artifact", pattern: /\/api\/artifacts[^\s"'<>`()[\],{}]*/g },
  { type: "local", pattern: /(?<![\w:/.-])(?:file:|files\/|\.\.?\/|[A-Za-z]:[\\/])(?:[^\s"'<>`()[\],{}]*[\\/])?[a-f0-9]{16}\.[a-z0-9]+(?![\w.-])[^\s"'<>`()[\],{}]*|(?<![\w./:%;&=?#@+-])[a-f0-9]{16}\.[a-z0-9]+/g },
] as const;

/** Stored attachments retain their existing ownership; a public destination source must own them. */
export async function checkAttachments(app: App, spaceId: string, body: string) {
  const checked = new Set<string>();
  const normalized = attachmentText(body);
  for (const text of new Set([body, normalized])) for (const address of ATTACHMENT_ADDRESSES) {
    for (const match of text.matchAll(address.pattern)) {
      const uri = text === body ? attachmentText(match[0]) : match[0];
      if (checked.has(uri)) continue;
      checked.add(uri);
      const segment = match[0] === uri ? uri : `${match[0]}（解码后 ${uri}）`;
      const file = address.type === "stored" && /^(?:omem-file:|\/api\/files\/)([a-f0-9]{16}\.[a-z0-9]+)(?:[?#].*)?$/.exec(uri)?.[1];
      if (!file) throw new HttpError(422, `附件地址 ${segment} 无法解析为目标空间的公开材料文件，请移除或改用公开附件`);
      const sources = await all<{ id: string }>(app.db, `select distinct s.id from stored_file_refs r join sources s on s.id=r.target
        where r.name=? and r.origin='sources' and s.space_id=? and s.deleted_at is null limit 100`, file, spaceId);
      const kept = await keptHereIds(app, sources.map(s => s.id));
      if (sources.some(s => !kept.has(s.id))) continue;
      throw new HttpError(422, `附件 ${segment} 没有目标空间的公开材料归属，请改用目标空间公开附件`);
    }
  }
}
