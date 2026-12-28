import { computed, reactive, ref } from "vue";
import { put } from "../../../api";
import { toast } from "../../../store";
import { lines, type ListenDetail, type ListenKnobs, type ListenView } from "./listen";
import type { FirstLookFields as FirstLook } from "../../rules/lib/first-look";
import type { Ref, ComputedRef } from "vue";

export function useListenForm(c: ComputedRef<ListenView | null>, detail: Ref<ListenDetail | null>) {
  // ---- settings form -----------------------------------------------------------------------------
  type KnobForm = Pick<ListenKnobs, "listen" | "depth" | "reply" | "ownerAsks" | "othersAsks" | "backlog" | "meetings" | "batchMinutes" | "perDay"> & {
    assist: "off" | "suggest" | "act";
    strictness: number | null;
    prefilter: "global" | "on" | "off";
    /** 快速通道, as FirstLookFields edits it: left out when off / none / the setting's default. */
    fast: FirstLook;
    /** 消息模板的 id；空字符串是按默认。 */
    template: string;
    /** 文档模板的 id；空字符串是不指定。 */
    docTemplate: string;
  };
  type Form = { note: string; chats: string[]; handle: string; skip: string; valid: string; knobs: KnobForm };
  function toForm(v: ListenView): Form {
    const k = v.knobs;
    return {
      note: v.note ?? "",
      chats: [...v.chats],
      handle: (v.brief?.handle ?? []).join("\n"),
      skip: (v.brief?.skip ?? []).join("\n"),
      valid: v.brief?.valid ?? "",
      knobs: {
        listen: k.listen, depth: k.depth, reply: k.reply, ownerAsks: k.ownerAsks, othersAsks: k.othersAsks, backlog: k.backlog, meetings: k.meetings,
        assist: k.assist ?? "off", batchMinutes: k.batchMinutes, perDay: k.perDay, strictness: k.strictness ?? null,
        prefilter: k.prefilter === undefined ? "global" : k.prefilter ? "on" : "off",
        fast: { ...(k.firstLook ? { firstLook: true } : {}), ...(k.probes?.length ? { probes: [...k.probes] } : {}), ...(k.firstTo ? { firstTo: k.firstTo } : {}) },
        template: k.template ?? "",
        docTemplate: k.docTemplate ?? "",
      },
    };
  }
  const form = reactive<Form>({ note: "", chats: [], handle: "", skip: "", valid: "", knobs: {} as KnobForm });
  const snapshot = ref("");
  function resetForm(v: ListenView) {
    const f = toForm(v);
    Object.assign(form, f);
    snapshot.value = JSON.stringify(f);
  }
  const dirty = computed(() => !!snapshot.value && JSON.stringify(form) !== snapshot.value);
  const saving = ref(false);
  const unconfirmed = computed(() => !!c.value?.brief && (!c.value.brief.confirmedAt || (c.value.brief.at ?? "") > c.value.brief.confirmedAt));
  /**
   * A matter's 关注 that does not reply has no handler reading its groups batch by batch: item-follow reads
   * them and notes what changed (src/adapters/channels/lark/messages/lark-watch.ts). The knobs for that handler apply once replies are on.
   */
  const readsOnly = computed(() => c.value?.kind === "item" && form.knobs.reply === "none");

  async function save() {
    const v = c.value;
    if (!v || saving.value) return;
    const was = JSON.parse(snapshot.value) as Form;
    const handle = lines(form.handle), skip = lines(form.skip);
    const problem =
      handle.length > 12 || skip.length > 12 ? "要处理的、不处理的各最多 12 条"
      : v.kind !== "default" && form.knobs.reply !== "none" && !handle.length ? "要在群里回复，先写要处理哪些消息（或回复选“不回，只看”）"
      : v.kind === "place" && !form.chats.length ? "关注至少要有一个群"
      : "";
    if (problem) {
      toast(problem, "error");
      return;
    }
    const body: Record<string, unknown> = {};
    if (form.note !== was.note) body.note = form.note.trim();
    if (form.handle !== was.handle || form.skip !== was.skip || form.valid !== was.valid || unconfirmed.value) body.brief = { handle, skip, valid: form.valid.trim() };
    // A matter's groups are edited on its line's page (人和群), never sent from here.
    if (v.kind === "place" && form.chats.join("\n") !== was.chats.join("\n")) body.chats = form.chats;
    const knobs: Record<string, unknown> = {};
    for (const key of Object.keys(form.knobs) as (keyof KnobForm)[]) {
      const now = form.knobs[key];
      if (JSON.stringify(now) === JSON.stringify(was.knobs[key])) continue;
      if (key === "fast") {
        const f = now as FirstLook, b = was.knobs.fast;
        if (!!f.firstLook !== !!b.firstLook) knobs.firstLook = !!f.firstLook;
        if (JSON.stringify(f.probes ?? []) !== JSON.stringify(b.probes ?? [])) knobs.probes = f.probes?.length ? f.probes : null;
        if ((f.firstTo ?? null) !== (b.firstTo ?? null)) knobs.firstTo = f.firstTo ?? null;
        continue;
      }
      knobs[key] = key === "prefilter" ? (now === "global" ? null : now === "on") : key === "template" || key === "docTemplate" ? now || null : now;
    }
    if (Object.keys(knobs).length) body.knobs = knobs;
    saving.value = true;
    try {
      const next = await put<ListenView>(`/api/listen/${encodeURIComponent(v.id)}`, body);
      if (detail.value?.context.id === next.id) {
        detail.value = { ...detail.value, context: next };
        resetForm(next);
      }
      toast(next.pendingApproval ? "已提交，等待本机账号持有人确认" : "已保存", "ok");
    } catch (e) {
      toast((e as Error).message, "error");
    } finally {
      saving.value = false;
    }
  }

  /** Changes outside the form (name, on/off) keep what is being typed in it. */
  async function update(body: Record<string, unknown>, done: string) {
    const v = c.value;
    if (!v) return;
    try {
      const next = await put<ListenView>(`/api/listen/${encodeURIComponent(v.id)}`, body);
      if (detail.value?.context.id === next.id) detail.value = { ...detail.value, context: next };
      toast(done, "ok");
    } catch (e) {
      toast((e as Error).message, "error");
    }
  }

  return { form, resetForm, dirty, saving, unconfirmed, readsOnly, save, update };
}
