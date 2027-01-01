import type { App } from "../../../core/app.ts";
import { all, one, run } from "../../../core/db.ts";
import { HttpError, sha256 } from "../../../core/util.ts";
import { DEF_DIR, isDefinitionPath } from "../../metrics/definitions.ts";
import { canonicalSourceId } from "../../sources/links/cite-anchors.ts";
import { entryCite } from "../../sources/shared/cites.ts";
import { markdownLinks, evidence, withoutLines } from "./markdown.ts";
import { addressOf, hrefFor, type Address } from "./address.ts";

type Row = { id: string; space_id: string; kind: string; title: string; uri: string; deleted_at: string | null };
const labels: Record<string, string> = {
  doc: "文档", chat: "聊天", note: "笔记", web: "网页", image: "图片", conversation: "会话",
  event: "日程", meeting: "会议", activity: "活动", work: "工作文件", code: "代码", entry: "共享",
};
const suffix = (id: string) => "~" + sha256(id).slice(0, 12);
export const addressKey = (a: Address) => sha256(hrefFor({ ...a, fragment: undefined }));

function location(row: Row): Address | null {
  const space = row.space_id;
  const title = row.title.replaceAll("\t", "　").replaceAll("/", "／").replaceAll("\\", "＼");
  const group = labels[row.kind];
  if (!group || !title && row.kind !== "code" && row.kind !== "work") return null;
  const work = row.uri.replace(/^work\//, "");
  if (row.kind === "work" && isDefinitionPath(row.uri))
    return { space, kind: "definitions", path: work.slice(DEF_DIR.length + 1) };
  const path = row.kind === "code" ? row.uri : row.kind === "work" ? work : title.endsWith(".md") ? title : title + ".md";
  return { space, kind: "sources", path: group + "/" + path };
}

// 一个可读地址不能在其他空间兜底，也不能因为文件改名或路径复用而改指另一份原件。
async function reserved(app: App, address: Address) {
  return (await one<{ source_ref: string }>(app.db, "select source_ref from source_addresses where address_key=? and space_id=?",
    addressKey(address), address.space))?.source_ref;
}

const originalAt = (app: App, id: string) => one<Row & { visibility: string }>(app.db,
  "select id, space_id, kind, title, uri, deleted_at, visibility from sources where id=?", id);

/** 只认原地址绑定和同一原件的迁出记录。共享入口和私有材料不能借旧地址转到别处。 */
export async function movedSource(app: App, address: Address): Promise<string | null> {
  if (!evidence(address)) return null;
  const ref = await reserved(app, address);
  const row = ref && await originalAt(app, ref);
  if (!row || row.deleted_at || row.visibility !== "space" || row.space_id === address.space) return null;
  const move = await one(app.db,
    `select 1 from source_moves m join spaces origin on origin.id=m.from_space join spaces destination on destination.id=?
      where m.source_id=? and m.from_space=? and origin.kind not in ('personal','worktree')
        and destination.kind not in ('personal','worktree') limit 1`, row.space_id, row.id, address.space);
  return move ? row.id : null;
}

export const disambiguatedAddress = (a: Address, id: string): Address => ({
  ...a, path: a.path.replace(/(\.[^./]+)?$/, (_, ext: string | undefined) => suffix(id) + (ext ?? "")),
});

async function candidates(app: App, address: Address) {
  const { space, kind, path } = address;
  const slash = path.indexOf("/");
  if (kind === "sources" && slash <= 0) return [];
  const group = kind === "definitions" ? "work" : Object.keys(labels).find(k => labels[k] === path.slice(0, slash));
  const file = kind === "definitions" ? DEF_DIR + "/" + path : path.slice(slash + 1);
  if (!group || !file) return [];
  if (group === "code" || group === "work") {
    const uri = group === "work" ? "work/" + file : file;
    return all<Row>(app.db, "select id, space_id, kind, uri, title, deleted_at from sources where space_id=? and kind=? and uri=?", space, group, uri);
  }
  const stem = file.replace(/\.md$/, ""), raw = stem.replaceAll("／", "/").replaceAll("＼", "\\");
  // 标题里的制表符以全角空格显示。原有全角空格重名时仍按完整名称消歧。
  const tabs = raw.replaceAll("　", "\t");
  const names = [stem, raw, tabs, stem + ".md", raw + ".md", tabs + ".md"];
  if (group === "entry") return all<Row>(app.db,
    `select e.id,e.space_id,'entry' kind,s.title,s.uri,s.deleted_at from source_entries e join sources s on s.id=e.source_id
     where e.space_id=? and e.revoked_at is null and s.title in (?,?,?,?,?,?)`, space, ...names);
  return all<Row>(app.db,
    "select id, space_id, kind, uri, title, deleted_at from sources where space_id=? and kind=? and title in (?,?,?,?,?,?)",
    space, group, ...names);
}

const same = (a: Address | null, b: Address) => a && a.kind === b.kind && a.space === b.space && a.path === b.path;
async function matches(app: App, address: Address) {
  const direct = (await candidates(app, address)).filter(r => same(location(r), address));
  const without = address.path.replace(/~[a-f0-9]{12}(?=(?:\.[^./]+)?$)/, "");
  if (without === address.path) return direct;
  const unmarked = { ...address, path: without };
  const marked = (await candidates(app, unmarked)).filter(r => same(location(r), unmarked) && same(disambiguatedAddress(unmarked, r.id), address));
  return [...direct, ...marked];
}

/** 对已核权的原件或入口，生成可逆路径。只读查询和导出不占用地址。 */
export async function sourceAddress(app: App, ref: string): Promise<Address | null> {
  const id = await canonicalSourceId(app, ref);
  let row: Row | undefined = await originalAt(app, id);
  if (!row) {
    const entry = await entryCite(app, ref);
    if (entry?.state !== "active" || !entry.original) return null;
    row = { ...entry.original, id: ref, space_id: entry.entry.spaceId, kind: "entry" };
  }
  if (row.deleted_at) return null;
  const a = location(row);
  if (!a || !addressOf(hrefFor(a))) return null;
  const claimed = await reserved(app, a);
  if (claimed === row.id) return a;
  if (!claimed) {
    const peers = await matches(app, a);
    if (peers.length === 1 && peers[0].id === row.id) return a;
  }
  const alternate = disambiguatedAddress(a, row.id);
  return await sourceAt(app, alternate) === row.id ? alternate : null;
}

/** 只做身份换算，一起查，按去掉行段的地址返回编号。读正文还须通过 resolveAddress 或原有受众检查。 */
export async function sourcesAt(app: App, addresses: readonly Address[]) {
  const asked = new Map(addresses.filter(evidence).map(a => [addressKey(a), a])), found = new Map<string, string>();
  if (!asked.size) return found;
  const bound = new Map((await all<{ address_key: string; source_ref: string }>(app.db,
    "select address_key, source_ref from source_addresses where address_key in (select value from json_each(?))",
    JSON.stringify([...asked.keys()]))).map(r => [r.address_key, r.source_ref]));
  for (const [key, a] of asked) {
    const rows = bound.has(key) ? [] : await matches(app, a);
    const ref = bound.get(key) ?? (rows.length === 1 && !rows[0].deleted_at ? rows[0].id : null);
    if (ref) found.set(withoutLines(a), ref);
  }
  return found;
}
export const sourceAt = async (app: App, a: Address) => (await sourcesAt(app, [a])).get(withoutLines(a)) ?? null;

/** 只在页面落盘的同一事务中调用。并发占用、撤回、重名不重定向。 */
export async function bindSourceAddress(app: App, a: Address, ref: string) {
  const bound = await reserved(app, a);
  if (!bound) {
    await run(app.db, "insert into source_addresses(address_key,space_id,source_ref) values(?,?,?)", addressKey(a), a.space, ref);
    return;
  }
  if (bound !== ref && await canonicalSourceId(app, bound) !== await canonicalSourceId(app, ref))
    throw new HttpError(409, "引用地址已指向其他材料，请重新核对");
}

/** 只为回执匹配已提及的目标，不代替阅读权限检查。 */
export async function citedAddresses(app: App, text: string) {
  return new Set((await sourcesAt(app, markdownLinks(text).flatMap(l => l.target ?? []))).values());
}
