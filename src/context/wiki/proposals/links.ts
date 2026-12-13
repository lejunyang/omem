import type { App } from "../../../core/app.ts";
import { all, one } from "../../../core/db.ts";
import { activeUser, listUsers } from "../../../core/users.ts";
import { HttpError } from "../../../core/util.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { keptHere, keptHereIds } from "../../../kernel/identity/visibility.ts";
import { resolveSlug } from "../pages/storage.ts";

/** Resolve each link in the destination, keeping its anchor and display label. */
export function promotionLinks(app: App, body: string, from: string, to: string) {
  const readers = listUsers(app).filter(u => activeUser(u) && can(app, u.id, "wiki.view", to));
  const fix = (raw: string) => {
    const colon = raw.indexOf(":");
    const slug = (colon < 0 ? raw : raw.slice(colon + 1)).trim();
    const space = colon < 0 ? from : raw.slice(0, colon).trim();
    if (colon < 0) {
      const target = resolveSlug(app, to, slug);
      if (target) return target;
      throw new HttpError(422, `链接 [[${raw}]] 在目标空间没有对应页，请改成显式 [[${from}:${slug}]] 并确认目标读者可读`);
    }
    if (!resolveSlug(app, space, slug) || readers.some(u => !can(app, u.id, "wiki.view", space)))
      throw new HttpError(422, `链接 [[${raw}]] 的页面不存在或目标空间读者不可读，请移除或改用目标空间页面`);
    return `${space}:${slug}`;
  };
  return body
    .replace(/\[\[([^\]|#]+)((?:#[^\]|]*)?(?:\|[^\]]*)?)\]\]/g, (_m, link: string, rest: string) => `[[${fix(link.trim())}${rest}]]`)
    .replace(/\]\(wiki:([^)#\s]+)/g, (_m, link: string) => `](wiki:${fix(decodeURIComponent(link))}`);
}

/** Same evidence boundary as memory promotion: only ordinary destination evidence. */
export function checkEvidence(app: App, spaceId: string, refs: string[]) {
  for (const ref of new Set(refs)) {
    const match = /^(src|mem):([\w-]+)(?:#L\d+(?:-L\d+)?)?$/.exec(ref);
    if (match) {
      const [, kind, id] = match;
      if (kind === "src") {
        const source = one<{ space_id: string; deleted_at: string | null }>(app.db,
          "select space_id,deleted_at from sources where id=?", id);
        if (source?.space_id === spaceId && !source.deleted_at && !keptHere(app, id)) continue;
      } else {
        const memory = one<{ space_id: string; user_id: string | null; agent: string | null }>(app.db,
          "select space_id,user_id,agent from memories where id=?", id);
        if (memory?.space_id === spaceId && memory.user_id === null && memory.agent === null) continue;
      }
    }
    throw new HttpError(422, `引用 ${ref} 不是目标空间的公开 src: 或共享 mem: 依据，请改用目标空间公开材料`);
  }
}

/** Extract destinations independently of Markdown titles, then tokenize HTML attributes. */
function attachmentUris(body: string) {
  const uris = [
    ...body.matchAll(/\]\(\s*(?:<([^<>\n]+)>|([^\s)]+))/g),
    ...body.matchAll(/^\s*\[[^\]]+\]:\s*(?:<([^<>\n]+)>|(\S+))/gm),
  ].map(match => match[1] ?? match[2]);
  for (const tag of body.matchAll(/<[a-z][^"'<>]*(?:(?:"[^"]*"|'[^']*')[^"'<>]*)*>/gi)) {
    for (const attr of tag[0].matchAll(/([^\s"'<>/=]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g)) {
      const name = attr[1].toLowerCase(), value = attr[2] ?? attr[3] ?? attr[4];
      if (name === "src" || name === "href") uris.push(value.trim());
      if (name === "srcset") uris.push(...srcsetUris(value));
    }
  }
  return uris.map(uri => decodeURIComponent(uri));
}

/** A srcset URL ends at whitespace; commas inside data URLs belong to the URL. */
function srcsetUris(value: string) {
  const uris: string[] = [];
  let rest = value;
  while (rest) {
    const candidate = /^[\s,]*(\S+)\s*/.exec(rest);
    if (!candidate) break;
    const uri = candidate[1];
    uris.push(uri.replace(/,+$/, ""));
    rest = rest.slice(candidate[0].length);
    if (uri.endsWith(",")) continue;
    const comma = rest.indexOf(",");
    if (comma < 0) break;
    rest = rest.slice(comma + 1);
  }
  return uris;
}

/** Stored attachments retain their existing ownership; a public destination source must own them. */
export function checkAttachments(app: App, spaceId: string, body: string) {
  for (const uri of new Set(attachmentUris(body))) {
    const file = /^(?:omem-file:|\/api\/files\/)([^?#/]+)(?:[?#].*)?$/.exec(uri)?.[1];
    if (file) {
      const sources = all<{ id: string }>(app.db, `select distinct s.id from stored_file_refs r join sources s on s.id=r.target
        where r.name=? and r.origin='sources' and s.space_id=? and s.deleted_at is null limit 100`, file, spaceId);
      const kept = keptHereIds(app, sources.map(s => s.id));
      if (sources.some(s => !kept.has(s.id))) continue;
      throw new HttpError(422, `附件 ${uri} 没有目标空间的公开材料归属，请改用目标空间公开附件`);
    }
    if (/^(?:file:|\/|\.\.?\/|[A-Za-z]:[\\/])/.test(uri) || !/^(?:[A-Za-z][A-Za-z0-9+.-]*:|#)/.test(uri))
      throw new HttpError(422, `附件或相对链接 ${uri} 无法在目标空间解析，请改用公开附件或显式 Wiki 链接`);
  }
}
