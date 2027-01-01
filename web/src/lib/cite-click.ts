import type { DirectiveBinding } from "vue";
import { get } from "../api";
import { openCitation, state, toast } from "../store";
import { accessKey, capIn } from "./caps";
import { knowledgeTarget, pageRoute } from "./wiki-references";
import { addressOf } from "../../../src/context/shared/addresses/address.ts";
import type { ProfileFact } from "../modules/profiles/lib/findings";

type Options = { space?: string; runId?: string; holder?: string; preview?: boolean; go: (path: string) => void };
export type RecordRef =
  | { type: "profile"; space: string; subject: string; title: string; facts: Omit<ProfileFact, "by">[] }
  | { type: "line"; space: string; id: string };
type Reference = RecordRef
  | { type: "source"; space: string; id: string; from?: number; to?: number }
  | { type: "page"; space: string; slug: string; fragment?: string };

export const unavailable = "引用不存在或你没有查看权限。";
export const lineRoute = (space: string, id: string) => `/${capIn("work.view", space) ? "work" : "items"}/${encodeURIComponent(id)}`;

export async function resolveReference(href: string) {
  const link = knowledgeTarget(href);
  if (!link) throw new Error(unavailable);
  const query = new URLSearchParams({ href: link.href });
  const result = await get<Reference & { fromSpace?: string; wikiSlug?: string }>(`/api/references/resolve?${query}`);
  const expected = { wiki: "page", sources: "source", definitions: "source", profiles: "profile", lines: "line" };
  const moved = (result.type === "source" || result.type === "page") && result.fromSpace === link.target.space;
  if (result.type !== expected[link.target.kind] || (result.space !== link.target.space && !moved)) throw new Error(unavailable);
  return result;
}

/** Only promote validated links after DOMPurify. Its URI policy still applies to all other HTML and public shares. */
export function vReadableLinks(el: HTMLElement, { value, oldValue }: DirectiveBinding<string>) {
  if (value === oldValue || !value.includes("data-omem=")) return;
  for (const a of el.querySelectorAll<HTMLAnchorElement>('a[href="#"][data-omem]')) {
    const link = knowledgeTarget(a.dataset.omem!);
    if (link && link.href === a.dataset.omem) a.setAttribute("href", link.href);
  }
}

let sequence = 0;
async function follow(a: HTMLAnchorElement, href: string, opts: Options, inDrawer: boolean) {
  const link = knowledgeTarget(href);
  if (!link) return toast("引用路径无效。", "error");
  const drawer = inDrawer || opts.preview;
  if (drawer && (link.target.kind === "profiles" || link.target.kind === "lines")) {
    return openCitation({ kind: "record", href }, !inDrawer);
  }
  const turn = sequence, viewer = accessKey(), url = location.href, top = state.trail.at(-1);
  const active = () => turn === sequence && viewer === accessKey() && a.isConnected && url === location.href && top === state.trail.at(-1);
  try {
    const ref = await resolveReference(href);
    if (!active()) return;
    if (!drawer && ref.wikiSlug?.startsWith("~" + link.target.kind + "/")) {
      opts.go(pageRoute(ref.space, ref.wikiSlug));
    } else if (ref.type === "profile") {
      openCitation({ kind: "record", href }, !inDrawer);
    } else if (ref.type === "source") {
      openCitation({ kind: "source", id: ref.id, from: ref.from, to: ref.to, holder: opts.holder, label: a.textContent ?? "" }, !inDrawer);
    } else if (ref.type === "page") {
      if (drawer) openCitation({ kind: "page", space: ref.space, slug: ref.slug, fragment: ref.fragment }, !inDrawer);
      else opts.go(pageRoute(ref.space, ref.slug, ref.fragment));
    } else if (ref.type === "line") opts.go(lineRoute(ref.space, ref.id));
  } catch (error) {
    if (!active()) return;
    if ((error as { status?: number }).status === 404) {
      a.classList.add("missing");
      a.title = unavailable;
      toast(unavailable, "error");
    } else toast("暂时无法打开引用，请稍后重试。", "error");
  }
}

/**
 * A click on rendered text (lib/markdown.ts): a citation opens in the citation drawer (one layer deeper
 * when the text is already inside it), a Wiki link goes to the page. Returns whether the click was taken.
 * `runId`: the text is about a coding run, so `路径:行` opens that run's file instead of an indexed original.
 * `holder`: the material the text is (page:…, mem:…, design:…): its `src:` citations open with it, so the drawer can follow a moved or changed passage.
 */
export function citeClick(e: MouseEvent, opts: Options): boolean {
  const el = e.target as HTMLElement;
  const a = el.closest("a") as HTMLAnchorElement | null;
  if (!a) return false;
  const inDrawer = !!el.closest(".drawer");
  sequence++;
  if (a.dataset.omem) {
    e.preventDefault();
    void follow(a, a.dataset.omem, opts, inDrawer);
    return true;
  }
  const cite = a.dataset.cite;
  if (cite) {
    e.preventDefault();
    const from = a.dataset.from ? Number(a.dataset.from) : undefined;
    const to = a.dataset.to ? Number(a.dataset.to) : undefined;
    const replace = !inDrawer;
    if (cite === "source" && a.dataset.uri && opts.runId) openCitation({ kind: "file", runId: opts.runId, path: a.dataset.uri, from, to }, replace);
    else if (cite === "source") openCitation(a.dataset.uri ? { kind: "source", uri: a.dataset.uri, space: opts.space ?? state.space, from, to, label: a.textContent ?? "", holder: opts.holder } : { kind: "source", id: a.dataset.ref, from, to, label: a.textContent ?? "", holder: opts.holder }, replace);
    else if (cite === "memory") openCitation({ kind: "memory", id: a.dataset.ref! }, replace);
    else if (cite === "message") openCitation({ kind: "message", id: a.dataset.ref! }, replace);
    return true;
  }
  if (a.dataset.wiki) {
    e.preventDefault();
    const target = addressOf("wiki:" + a.dataset.wiki, { space: opts.space ?? state.space, slug: "index" });
    if (!target) toast("引用路径无效。", "error");
    else if (inDrawer || opts.preview) openCitation({ kind: "page", space: target.space, slug: target.path, fragment: target.fragment }, !inDrawer);
    else opts.go(pageRoute(target.space, target.path, target.fragment));
    return true;
  }
  return false;
}
