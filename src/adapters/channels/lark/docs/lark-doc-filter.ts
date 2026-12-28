import { seqMap } from "../../../../core/seq.ts";
import { asLarkUser } from "../auth/lark-user.ts";
import type { App } from "../../../../core/app.ts";
import { HttpError } from "../../../../core/util.ts";
import { findSpace } from "../../../../core/spaces.ts";
import { findUser, OWNER, updateUser } from "../../../../core/users.ts";
import { memberHomingByAccess, memberHomingOn, memberHomingWanted, teamSpacesFor } from "../../../../context/sources/intake/member-homing.ts";
import { larkActing, larkCli } from "../lark-cli.ts";
import { personalLibrary, wikiNode, type WikiNode } from "./lark-wiki.ts";
import { larkConfig } from "../module/config.ts";
import { captureBook, captureSettings, noteNotKept, refused, ruleCalled, saveCaptureSetting, type CaptureFacts, type Bound, type CaptureScope, type Decided, type Fallback, type Judged } from "../../../../kernel/identity/capture/rules.ts";
import { judgeWhole, saidOf, wholeId } from "../../../../kernel/identity/capture/judge.ts";
import type { CapturePolicy } from "../../../../core/config.ts";

/**
 * Which Feishu documents a person lets omem keep on its own (docs/v2/kernel/multi-user.md, “文档采集的范围”):
 * the documents they opened lately (lark-personal.ts captureRecentDocs), the documents those link to
 * or list as child pages, and for the owner the documents linked in captured chats. Each person says it for
 * single documents, a knowledge-base page with everything under it, a whole knowledge base, a cloud-space
 * folder, or by rules (kernel/identity/capture/rules.ts); their personal document library is one switch.
 * A document someone hands the assistant themselves is not filtered: they asked for it.
 */
export type DocRule = { kind: "doc" | "wiki" | "space" | "folder"; token: string; url: string; title?: string };
export type DocCapture = {
  /** Their recently opened documents are read at all (the owner's is `lark.capture.recentDocs`). */
  on: boolean;
  /** Skip everything in their personal document library (default on for members, off for the owner). */
  skipLibrary: boolean;
  exclude: DocRule[];
  /**
   * Members with a team space to capture into: whether their documents are filed there (their own switch;
   * `active`: in effect now), the spaces' names, and `byAccess`: once filed, read in full only by those
   * Feishu lets view the document (off unless they turn it on).
   */
  teamHoming?: { on: boolean; active: boolean; spaces: string[]; byAccess: boolean };
};
/**
 * `teamHoming`: false when the member turned off having their documents filed into team spaces;
 * `teamHomingByAccess`: true when the ones filed keep Feishu's own permission (sources/member-homing.ts).
 */
export type DocCaptureSettings = { skipLibrary?: boolean; teamHoming?: boolean; teamHomingByAccess?: boolean };
declare module "../../../../core/users.ts" {
  interface UserSettings {
    /** Which documents omem leaves out when it keeps them on its own (this file). */
    larkDocs?: DocCaptureSettings;
  }
}
const MAX_RULES = 100;

async function teamHomingOf(app: App, userId: string): Promise<Pick<DocCapture, "teamHoming">> {
  const spaces = await teamSpacesFor(app, userId);
  if (!spaces.length || app.config.archive.members === false) return {};
  return { teamHoming: { on: await memberHomingWanted(app, userId), active: await memberHomingOn(app, userId), spaces: await seqMap(spaces, async (id) => (await findSpace(app, id))?.name ?? id), byAccess: await memberHomingByAccess(app, userId) } };
}

export async function docCaptureOf(app: App, userId: string): Promise<DocCapture> {
  const u = await findUser(app, userId);
  const s = u?.settings.larkDocs ?? {};
  const owner = userId === OWNER;
  return {
    // Members who connected before this switch existed keep what they had (on); the login page and the account page set it.
    on: owner ? larkConfig(app).capture.recentDocs : u?.settings.larkCapture?.docs ?? true,
    skipLibrary: s.skipLibrary ?? !owner,
    exclude: (await captureSettings(app, userId, "lark")).flatMap(({ kind, target, name, url, collect }) => (kind === "chat" || collect !== "skip" ? [] : [{ kind, token: target, url, ...(name ? { title: name } : {}) }])),
    // A member with a team space to capture into: their own switch, the spaces, and whether it is in effect now (the owner's switches count too).
    ...(owner ? {} : await teamHomingOf(app, userId)),
  };
}

/** What a link points at, as a rule; null for something that is not a document, a folder or a knowledge base. */
export function parseDocRule(input: string): DocRule | null {
  let u: URL;
  try { u = new URL(input.trim()); } catch { return null; }
  if (!/^https?:$/.test(u.protocol)) return null;
  const parts = u.pathname.split("/").filter(Boolean);
  const url = `${u.origin}${u.pathname}`;
  const tok = (s: string | undefined) => (s && /^[A-Za-z0-9_-]{3,80}$/.test(s) ? s : null);
  if (parts[0] === "wiki" && parts[1] === "space") { const t = tok(parts[2]); return t ? { kind: "space", token: t, url } : null; }
  if (parts[0] === "wiki" && parts[1] === "settings") { const t = tok(parts[2]); return t ? { kind: "space", token: t, url: `${u.origin}/wiki/space/${t}` } : null; }
  if (parts[0] === "wiki") { const t = tok(parts[1]); return t ? { kind: "wiki", token: t, url } : null; }
  if (parts[0] === "drive" && parts[1] === "folder") { const t = tok(parts[2]); return t ? { kind: "folder", token: t, url } : null; }
  if (["docx", "docs", "doc", "sheets", "base", "mindnotes", "file", "slides"].includes(parts[0] ?? "")) { const t = tok(parts[1]); return t ? { kind: "doc", token: t, url } : null; }
  return null;
}

/** As the person whose list it is (the owner's own login otherwise). */
export const asThem = <T>(app: App, userId: string, fn: () => Promise<T>) => (userId === OWNER || larkActing()?.userId === userId ? fn() : asLarkUser(app, userId, fn));

/** A title for the rule, as far as their login can read it; a rule without one shows its link. */
export async function describeDocRule(app: App, userId: string, rule: DocRule): Promise<DocRule> {
  try {
    return await asThem(app, userId, async () => {
      if (rule.kind === "wiki" || rule.kind === "doc") {
        const n = await wikiNode(app, rule.token).catch(() => null);
        if (n?.title) return { ...rule, title: n.title };
      }
      if (rule.kind === "space") {
        const v = await larkCli(["wiki", "spaces", "get", "--params", JSON.stringify({ space_id: rule.token }), "--as", "user", "--format", "json"], 30_000);
        const name = (v?.data ?? v)?.space?.name;
        if (typeof name === "string" && name.trim()) return { ...rule, title: name.trim().slice(0, 200) };
      }
      return rule;
    });
  } catch {
    return rule;
  }
}

export async function setDocCapture(app: App, userId: string, patch: { on?: boolean; skipLibrary?: boolean; teamHoming?: boolean; teamHomingByAccess?: boolean; add?: string; remove?: string }) {
  const u = await findUser(app, userId);
  if (!u) throw new HttpError(404, "没有这个用户");
  if (patch.on !== undefined && userId === OWNER) throw new HttpError(400, "你自己的在 设置 → 采集 → 飞书文档 里开关");
  const { exclude } = await docCaptureOf(app, userId);
  if (patch.add) {
    const rule = parseDocRule(patch.add);
    if (!rule) throw new HttpError(400, "认不出这个链接：贴飞书文档、知识库页面、知识库首页或云空间文件夹的链接");
    if (exclude.length >= MAX_RULES) throw new HttpError(400, `最多排除 ${MAX_RULES} 项`);
    if (!exclude.some((r) => r.kind === rule.kind && r.token === rule.token)) {
      const { title } = await describeDocRule(app, userId, rule);
      await saveCaptureSetting(app, userId, "lark", { kind: rule.kind, target: rule.token, url: rule.url, name: title, collect: "skip" });
    }
  }
  for (const r of exclude) if (r.token === patch.remove) await saveCaptureSetting(app, userId, "lark", { kind: r.kind, target: r.token, collect: null });
  const larkDocs: DocCaptureSettings = { ...(u.settings.larkDocs ?? {}), ...(patch.skipLibrary !== undefined ? { skipLibrary: patch.skipLibrary } : {}), ...(patch.teamHoming !== undefined && userId !== OWNER ? { teamHoming: patch.teamHoming } : {}), ...(patch.teamHomingByAccess !== undefined && userId !== OWNER ? { teamHomingByAccess: patch.teamHomingByAccess } : {}) };
  await updateUser(app, userId, { settings: { larkDocs, ...(patch.on !== undefined ? { larkCapture: { ...(u.settings.larkCapture ?? {}), docs: patch.on } } : {}) } });
  return docCaptureOf(app, userId);
}

const FOLDER_MAX = 2000;
const FOLDER_DEPTH = 5;
const FOLDER_TTL = 30 * 60_000;
/** Document tokens under an excluded folder, by person and folder; listed again after half an hour. */
const folderCache = new Map<string, { until: number; tokens: Promise<Set<string>> }>();
async function listFolder(token: string) {
  const found = new Set<string>();
  const queue: [string, number][] = [[token, 0]];
  while (queue.length && found.size < FOLDER_MAX) {
    const [folder, depth] = queue.shift()!;
    let page = "";
    for (let i = 0; i < 20 && found.size < FOLDER_MAX; i++) {
      const v = await larkCli(["drive", "files", "list", "--params", JSON.stringify({ folder_token: folder, page_size: 200, ...(page ? { page_token: page } : {}) }), "--as", "user", "--format", "json"], 60_000);
      const d = v?.data ?? v;
      for (const f of (d?.files ?? []) as { token?: string; type?: string; shortcut_info?: { target_token?: string } }[]) {
        if (f.type === "folder" && f.token) { if (depth + 1 < FOLDER_DEPTH) queue.push([f.token, depth + 1]); continue; }
        const t = f.shortcut_info?.target_token ?? f.token;
        if (t) found.add(t);
      }
      if (!d?.has_more || !d?.next_page_token) break;
      page = String(d.next_page_token);
    }
  }
  return found;
}

/** The path token of a document link and whether it is a knowledge-base page. */
function tokenOf(url: string): { token: string; wiki: boolean } | null {
  const r = parseDocRule(url);
  return r && (r.kind === "doc" || r.kind === "wiki") ? { token: r.token, wiki: r.kind === "wiki" } : null;
}

type DocRead = { title: string; text: string };
const KIND_LABELS = { doc: "排除的文档", folder: "排除的文件夹", space: "排除的知识库", wiki: "排除的知识库页面" };

/**
 * For one capture pass, what this person said about documents. Runs as whoever is capturing (the caller is
 * already inside their Feishu login). Looks a knowledge-base page up once, and walks up its parents only when
 * something said needs it; an unreadable lookup keeps the document (it then fails to import the usual way
 * rather than being hidden by a guess).
 */
export async function docRules(app: App, userId: string) {
  const { skipLibrary } = await docCaptureOf(app, userId);
  const book = await captureBook(app, userId, "lark");
  const said = [...book.settings.values()].filter((s) => s.kind !== "chat");
  const folders = [...new Set([...said.filter((s) => s.kind === "folder").map((s) => s.target), ...book.targets().flatMap((t) => /^folder:(.+)$/.exec(t)?.[1] ?? [])])];
  const climb = said.some((s) => s.kind === "wiki") || book.uses("target");
  const needWiki = climb || skipLibrary || said.some((s) => s.kind === "space");
  const quiet = !said.length && !skipLibrary && !book.rules;
  const nodes = new Map<string, Promise<WikiNode | null>>();
  const node = (t: string) => {
    if (!nodes.has(t)) nodes.set(t, wikiNode(app, t).catch(() => null));
    return nodes.get(t)!;
  };
  let library: Promise<string | null> | null = null;
  const inFolder = async (folder: string, token: string) => {
    const key = `${userId}:${folder}`;
    let hit = folderCache.get(key);
    if (!hit || hit.until < Date.now()) {
      hit = { until: Date.now() + FOLDER_TTL, tokens: listFolder(folder).catch(() => new Set<string>()) };
      folderCache.set(key, hit);
    }
    return (await hit.tokens).has(token);
  };
  /** The document, then what it is in from near to far: folders, the pages above it, its knowledge base. */
  async function look(url: string, read?: DocRead): Promise<{ facts: CaptureFacts; inLibrary: boolean } | null> {
    const t = tokenOf(url);
    if (!t) return null;
    const target = [t.token];
    if (!t.wiki) for (const f of folders) if (await inFolder(f, t.token)) target.push(f, `folder:${f}`);
    const n = needWiki ? await node(t.token) : null;
    if (n) {
      target.push(n.objToken, n.nodeToken);
      if (climb) {
        let up = n.parentNodeToken;
        for (let i = 0; up && i < 64; i++) {
          target.push(up);
          up = (await node(up))?.parentNodeToken;
        }
      }
      target.push(n.spaceId);
    }
    const inLibrary = skipLibrary && !!n?.spaceId && n.spaceId === (await (library ??= personalLibrary(app).catch(() => null)));
    return { facts: { kind: "doc", target, name: read?.title ?? n?.title, text: read?.text }, inLibrary };
  }
  /** “不采集我的个人文档库” is their own switch. */
  const fallbackOf = (seen: { inLibrary: boolean }): Fallback<CapturePolicy> => (seen.inLibrary ? { own: "skip" } : "ingest");
  const why = (d: Decided<CapturePolicy>, target: string[]) => {
    if (d.by === "default") return "个人文档库";
    if (d.by === "rule") return ruleCalled(d);
    const s = said.find((x) => x.collect && target.includes(x.target))!;
    return `${KIND_LABELS[s.kind as keyof typeof KIND_LABELS]}${s.kind !== "doc" && s.name ? `《${s.name}》` : ""}`;
  };
  return {
    /** Why it is left out, null to keep it: asked before it is read, and again with what it says. */
    async skip(url: string, read?: DocRead): Promise<string | null> {
      const seen = quiet ? null : await look(url, read);
      if (!seen) return null;
      const fallback = fallbackOf(seen);
      if (!read ? book.mayKeep(seen.facts, fallback) : book.open("collect", seen.facts, fallback).length) return null;
      const d = book.collect(seen.facts, fallback);
      if (d.value !== "skip") return null;
      if (refused(d)) await noteNotKept(app, userId, { channel: "lark", kind: "doc", target: url }, d);
      return why(d, seen.facts.target!);
    },
    /** Who they said it is for; null when they said nothing. */
    async scope(url: string, read: DocRead): Promise<CaptureScope | null> {
      const seen = quiet ? null : await look(url, read);
      const d = seen && book.scope(seen.facts, "shared");
      return d && d.by !== "default" ? d.value : null;
    },
    /** By their own sentences, on what the plugins left of it. */
    async judge(url: string, read: DocRead, to: Bound): Promise<Judged> {
      const seen = book.sentences.size ? await look(url, read) : null;
      return seen ? judgeWhole(app, { userId, kind: "doc", about: { channel: "lark", kind: "doc", target: url }, ...read, ...to, book, facts: seen.facts, collect: fallbackOf(seen), scope: "shared" }) : {};
    },
    /** Of what was just captured, what is to be digested: not what they said to only keep. */
    async digested(docs: ({ id: string; url: string } & DocRead)[]): Promise<string[]> {
      const out: string[] = [];
      for (const { id, url, ...read } of docs) {
        const seen = quiet ? null : await look(url, read);
        if (!seen || book.collect({ ...seen.facts, said: saidOf(app, userId, wholeId(url, read.text)) }, "ingest").value !== "store") out.push(id);
      }
      return out;
    },
    /** Changes with the rules: what was left out for its content is looked at again then. */
    version: book.version,
  };
}
