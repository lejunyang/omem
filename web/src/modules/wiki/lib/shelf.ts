import { post } from "../../../api";
import { promptDialog } from "../../../lib/dialog";
import { toast } from "../../../store";

/** 收起和恢复 Wiki 页（src/context/wiki/pages/shelved.ts）。`by` 是收起它的人的 id。 */
export type Shelved = { at: string; by: string; why: string };
export type ShelvedPage = Shelved & { slug: string; title: string; summary: string };
type Results = { results: { slug: string; ok: boolean; error?: string }[] };

const at = (space: string, what: string) => `/api/wiki/${encodeURIComponent(space)}/${what}`;
async function change(space: string, what: "shelve" | "unshelve", body: { slugs: string[]; why?: string }, done: string): Promise<boolean> {
  try {
    const { results } = await post<Results>(at(space, what), body);
    const failed = results.filter((r) => !r.ok), ok = results.length - failed.length;
    if (failed.length) toast(`${ok ? `${done} ${ok} 页，` : ""}${failed.length} 页没成：${failed[0].error}`, "error");
    else toast(ok > 1 ? `${done} ${ok} 页` : done, "ok");
    return ok > 0;
  } catch (e) {
    toast((e as Error).message, "error");
    return false;
  }
}
export const restorePages = (space: string, slugs: string[]) => change(space, "unshelve", { slugs }, "已恢复");
/** 问一句为什么，再收起。没收成或不收了给 false。 */
export async function shelvePage(space: string, slug: string, title: string): Promise<boolean> {
  const why = (await promptDialog(`收起「${title}」？`, { message: "收起后目录和搜索里看不到它，原来的链接还能打开，随时能恢复。写一句为什么收，以后翻到时看得懂。", value: "", okText: "收起" }))?.trim();
  return why ? change(space, "shelve", { slugs: [slug], why }, "已收起") : false;
}
