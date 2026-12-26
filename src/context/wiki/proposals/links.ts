import { seqFilter, seqReplace, seqSome } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { all, one } from "../../../core/db.ts";
import { activeUser, listUsers } from "../../../core/users.ts";
import { HttpError } from "../../../core/util.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { keptHere, keptHereIds } from "../../../kernel/identity/visibility.ts";
import { resolveSlug } from "../pages/storage.ts";

/** Resolve each link in the destination, keeping its anchor and display label. */
export async function promotionLinks(app: App, body: string, from: string, to: string) {
  const readers = await seqFilter(await listUsers(app), async u => activeUser(u) && await can(app, u.id, "wiki.view", to));
  const fix = async (raw: string) => {
    const colon = raw.indexOf(":");
    const slug = (colon < 0 ? raw : raw.slice(colon + 1)).trim();
    const space = colon < 0 ? from : raw.slice(0, colon).trim();
    if (colon < 0) {
      const target = await resolveSlug(app, to, slug);
      if (target) return target;
      throw new HttpError(422, `链接 [[${raw}]] 在目标空间没有对应页，请改成显式 [[${from}:${slug}]] 并确认目标读者可读`);
    }
    if (!await resolveSlug(app, space, slug) || await seqSome(readers, async u => !await can(app, u.id, "wiki.view", space)))
      throw new HttpError(422, `链接 [[${raw}]] 的页面不存在或目标空间读者不可读，请移除或改用目标空间页面`);
    return `${space}:${slug}`;
  };
  return seqReplace(await seqReplace(body, /\[\[([^\]|#]+)((?:#[^\]|]*)?(?:\|[^\]]*)?)\]\]/g, async (_m, link: string, rest: string) => `[[${await fix(link.trim())}${rest}]]`), /\]\(wiki:([^)#\s]+)/g, async (_m, link: string) => `](wiki:${await fix(decodeURIComponent(link))}`);
}

/** Same evidence boundary as memory promotion: only ordinary destination evidence. */
export async function checkEvidence(app: App, spaceId: string, refs: string[]) {
  for (const ref of new Set(refs)) {
    const match = /^(src|mem):([\w-]+)(?:#L\d+(?:-L\d+)?)?$/.exec(ref);
    if (match) {
      const [, kind, id] = match;
      if (kind === "src") {
        const source = await one<{ space_id: string; deleted_at: string | null }>(app.db,
          "select space_id,deleted_at from sources where id=?", id);
        if (source?.space_id === spaceId && !source.deleted_at && !await keptHere(app, id)) continue;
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
