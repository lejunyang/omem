import type { App } from "../../../core/app.ts";
import { one } from "../../../core/db.ts";
import { findSpace } from "../../../core/spaces.ts";
import { HttpError } from "../../../core/util.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { contextActive } from "../../../kernel/modules/context-state.ts";
import { definitionAudience, definitionSpaces } from "../../metrics/definition/scope.ts";
import { keptHere } from "../../../kernel/identity/visibility.ts";
import { isDefinitionPath } from "../../metrics/definitions.ts";
import { type Address, hrefFor } from "../../shared/addresses/address.ts";
import { markdownLinks, replaceLinks, changeHref, citationOf } from "../../shared/addresses/markdown.ts";
import { sourceForReaders } from "../../shared/addresses/resolve.ts";
import { bindSourceAddress, sourceAddress } from "../../shared/addresses/source.ts";
import { canonicalSourceId } from "../../sources/links/cite-anchors.ts";
import type { Source } from "../../sources/store.ts";
import { evidenceText } from "../pages/links.ts";
import { acceptsDefinitions } from "../../metrics/accepts.ts";
import { definitionBinding, definitionSnapshot, definitionMatches, storeDefinition, type Files } from "./files.ts";

type Contact = { id: string; address: Address };
export type Publication = { text: string; links: Contact[] };
const available = async (app: App, space: string) => {
  const sp = await findSpace(app, space);
  return !!sp && sp.kind !== "worktree";
};

export async function useWikiDefinitions(app: App, space: string, user: string) {
  return contextActive("definitions") && contextActive("sources") && contextActive("pages") &&
    await can(app, user, "wiki.view", space) && await can(app, user, "metrics.view", space) &&
    await can(app, user, "sources.view", space) && await available(app, space);
}

export async function checkDefinitionHome(app: App, space: string) {
  if (!await available(app, space) || !acceptsDefinitions(app, space))
    throw new HttpError(409, "这个空间未收录数据口径。请按材料和业务归属查找已启用的空间，或在目录提纲里给相应栏目的“打开时另外列出”加上“口径”。");
}

/** 在一批正文里复用授权和地址。只有原件身份、受众和原有行号都能保留时才改写链接。 */
export async function definitionPublisher(app: App, space: string, limit?: readonly string[] | null, users: readonly string[] = []) {
  const readers = await definitionAudience(app, space, users);
  const spaces = await definitionSpaces(app, space, limit);
  const cache = new Map<string, Contact | null>();
  return async (body: string): Promise<Publication> => {
    const links = markdownLinks(body), used = new Map<string, Contact>();
    for (const link of links) {
      if (!link.href.startsWith("src:")) continue;
      const c = citationOf(link);
      if (!c || !/^[\w-]+$/.test(c.ref)) continue;
      if (!cache.has(c.ref)) {
        const doc = await sourceForReaders(app, c.ref, readers, spaces);
        const address = doc && doc.id === c.ref && (doc.original.visibility === "space" || doc.id !== doc.original.id)
          && (doc.space === space || doc.id === doc.original.id && !await keptHere(app, doc.id))
          ? await sourceAddress(app, doc.id) : null;
        cache.set(c.ref, address && address.space === doc?.space ? { id: c.ref, address } : null);
      }
      const ref = cache.get(c.ref);
      if (ref) used.set(c.ref, ref);
    }
    const text = replaceLinks(body, links, link => {
      if (!link.href.startsWith("src:")) return;
      const contact = used.get(citationOf(link)?.ref ?? "");
      if (contact) return changeHref(link, hrefFor({ ...contact.address, fragment: link.href.split("#")[1] }));
    });
    return { text, links: [...used.values()] };
  };
}

export async function saveDefinition(app: App, input: {
  source: Source; priorHash?: string; publication: Publication; diskBase?: string;
}, batch?: Files) {
  const { source: s, priorHash, publication: pub, diskBase } = input;
  if (s.kind !== "work" || !isDefinitionPath(s.uri) || s.visibility !== "space" || s.deletedAt) return;
  await checkDefinitionHome(app, s.spaceId);
  for (const link of pub.links) await bindSourceAddress(app, link.address, link.id);
  await storeDefinition(app, { id: s.id, space: s.spaceId, uri: s.uri, priorHash, index: s.hash, text: pub.text, diskBase }, batch);
}

/** 兼容索引仍保留 src: 编号，字段检查、旧引用和历史回放继续用同一行号。 */
export async function definitionEvidence(app: App, space: string, input: string, userIds: readonly string[], limit?: readonly string[] | null) {
  if (!input.includes("omem:")) return input;
  const readers = await definitionAudience(app, space, userIds);
  return evidenceText(app, input, { readers, spaces: await definitionSpaces(app, space, limit) });
}

/** 文件用可读地址写依据，索引留着原编号。换成同一种写法再逐字比，认不出的地址照原样，不猜。 */
export async function sameDefinition(app: App, file: string, index: string) {
  const plain = async (body: string) => {
    // Windows 上的 Git 合并后可能写成 CRLF。
    const text = await evidenceText(app, body.replace(/\r\n?/g, "\n"));
    const links = markdownLinks(text).filter(l => l.href.startsWith("src:")), ids = new Map<string, string>();
    for (const link of links) {
      const ref = citationOf(link)?.ref;
      if (ref && !ids.has(ref)) ids.set(ref, await canonicalSourceId(app, ref));
    }
    return replaceLinks(text, links, link => {
      const c = citationOf(link);
      if (c) return changeHref(link, "src:" + ids.get(c.ref) + (c.lineStart ? `#L${c.lineStart}-L${c.lineEnd}` : ""));
    });
  };
  return await plain(file) === await plain(index);
}

export async function readDefinitionBody(app: App, source: Source) {
  const binding = await definitionBinding(app, source.id);
  const loc = { space: source.spaceId, uri: source.uri, index: source.hash };
  if (!binding) {
    const row = await one<{ text: string }>(app.db, "select text from sources where id=? and deleted_at is null and hash=?", source.id, source.hash);
    if (!row) throw new HttpError(409, "口径已更新，请重新打开。");
    return { body: row.text, revision: null };
  }
  const file = definitionSnapshot(app, source.id, loc);
  if (!file || !definitionMatches(binding, loc, file))
    throw new HttpError(409, "口径的 Wiki 文件已变化。请在本机核对后用 omem wiki definitions 同步，再重新打开。");
  return { body: file.text, revision: file.revision };
}
