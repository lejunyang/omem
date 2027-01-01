import { get, post } from "../../../api";
import { promptDialog } from "../../../lib/dialog";
import { toast } from "../../../store";
import type { Finding, Profile } from "./findings";

/** Reading 整理结果 and profiles, and marking one wrong (docs/v2/context/source-findings.md; the shapes are in lib/findings.ts). */

export async function loadFindings(q: { chat?: string; item?: string; source?: string }, opts: { limit?: number; before?: string } = {}) {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) if (v) p.set(k, v);
  if (opts.limit) p.set("limit", String(opts.limit));
  if (opts.before) p.set("before", opts.before);
  return (await get<{ findings: Finding[] }>(`/api/findings?${p}`)).findings;
}

export async function loadProfile(subject: string, space?: string) {
  return get<Profile>(`/api/profiles?${new URLSearchParams({ subject, ...(space ? { space } : {}) })}`);
}

/** The subject (`person:<键>`) of a person card page (`people/<名字>-<邮箱前缀>`), or null. */
export async function personOfPage(slug: string) {
  return (await get<{ subject: string | null }>(`/api/profiles/person-of-page?page=${encodeURIComponent(slug)}`)).subject;
}

/**
 * Ask why it is wrong and mark it so. Returns whether it was marked (then the caller drops it from the list).
 * `what`: the sentence, shown in the dialog so it is clear which one.
 */
export async function retract(kind: "finding" | "fact", id: string, what: string): Promise<boolean> {
  const reason = await promptDialog("这条整理有误？", {
    message: `${what}\n写一句哪里不对。这条会标为有误、不再给之后的整理和问答用，原来的说法留在修订记录里。`,
    placeholder: "比如：说的是另一个群的事；小王只是转述，不是他在推",
    okText: "标为有误",
    danger: true,
  });
  if (reason === null) return false;
  if (!reason.trim()) {
    toast("写一句哪里不对再标", "error");
    return false;
  }
  try {
    await post(kind === "finding" ? `/api/findings/${encodeURIComponent(id)}/retract` : `/api/profile-facts/${encodeURIComponent(id)}/retract`, { reason: reason.trim() });
    toast("已标为有误", "ok");
    return true;
  } catch (e) {
    toast((e as Error).message, "error");
    return false;
  }
}
