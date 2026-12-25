import { computed, inject, provide, ref, type InjectionKey } from "vue";
import { useRoute, useRouter } from "vue-router";
import { get, post, put } from "../../../api";
import { moduleOn } from "../../../lib/caps";
import { confirmDialog } from "../../../lib/dialog";
import { toast } from "../../../store";
import type { Collect, Draft, JudgeView, MyCapture, MyChat, NotKept, Rule, Scope, Setting } from "./my-material";

export type Tab = "collect" | "kept" | "log";
type Patch = { name?: string; collect?: Collect | null; scope?: Scope | null };

/** The rules for everyone are changed at an address of their own (adapters/channels/lark/http/my-capture.ts), which only the owner may call. */
export const rulesAt = (everyone?: boolean) => (everyone ? "/api/lark/everyone-capture" : "/api/lark/my-capture");

/**
 * What the parts of “采集设置” share (components/mine/): the person's settings and rules, their recent chats as Feishu
 * lists them (slow, so asked once and again only when what is done with them may have changed), and the rule being written.
 * 设置 → 采集 uses it for the rules for everyone (settings/components/EveryoneRules.vue).
 */
function create() {
  const route = useRoute(), router = useRouter();
  const info = ref<MyCapture | null>(null), failed = ref("");
  const chats = ref<MyChat[] | null>(null), chatsFailed = ref(""), listing = ref(false);
  const editing = ref<Draft | null>(null);
  const tab = computed<Tab>(() => (!moduleOn("lark") ? "log" : route.query.section === "team-documents" || route.query.tab === "kept" ? "kept" : route.query.tab === "log" ? "log" : "collect"));
  /** `section=team-documents` is what the weekly note links to. */
  const team = computed(() => route.query.section === "team-documents" || route.query.where === "team");
  const goto = (to: Tab, where?: "team") => router.replace({ query: { section: "mine", ...(to === "collect" ? {} : { tab: to }), ...(where ? { where } : {}) } });

  async function load() {
    try {
      info.value = await get<MyCapture>("/api/lark/my-capture");
      failed.value = "";
    } catch (e) {
      failed.value = (e as Error).message;
    }
  }
  let asked = 0;
  async function listChats() {
    const mine = ++asked;
    listing.value = true;
    try {
      const r = await get<{ chats: MyChat[] }>("/api/lark/my-capture/chats");
      if (mine === asked) [chats.value, chatsFailed.value] = [r.chats, ""];
    } catch (e) {
      if (mine === asked) chatsFailed.value = (e as Error).message;
    }
    if (mine === asked) listing.value = false;
  }
  /** After a rule or a default changed: what is done with the listed chats may differ now. */
  const changed = () => Promise.all([load(), chats.value ? listChats() : undefined]);

  /** One chat (by id) or document, folder, knowledge base (by link). */
  async function decide(target: string, patch: Patch, note: string): Promise<boolean> {
    let filed: string[];
    try {
      filed = (await put<{ setting: Setting; filed: string[] }>("/api/lark/my-capture/setting", { target, ...patch })).filed;
    } catch (e) {
      toast((e as Error).message, "error");
      return false;
    }
    toast(note, "ok");
    for (const c of chats.value ?? []) if (c.chatId === target) Object.assign(c, patch.collect ? { collect: { value: patch.collect, by: "setting" } } : {}, patch.scope ? { scope: { value: patch.scope, by: "setting" } } : {});
    await Promise.all([load(), chats.value && (patch.collect === null || patch.scope === null) ? listChats() : undefined]);
    if (filed.length && (await confirmDialog("团队空间里还有一份", {
      message: `以前归到${filed.map((s) => `「${s}」`).join("、")}的那份还在那里，能看那个空间的人照样能看。以后新的内容不会再写过去。要把那份拿回来，去清单里移回。`, okText: "去移回",
    }))) void goto("kept", "team");
    return true;
  }

  async function saveRule(rule: Partial<Rule>, id?: string, everyone?: boolean) {
    await (id ? put(`${rulesAt(everyone)}/rules/${id}`, rule) : post(`${rulesAt(everyone)}/rules`, rule));
    void changed();
  }
  /** 用哪个模型判断；`chat`：这个会话过不过模型。 */
  async function chooseJudge(patch: { use?: string | null; chat?: { id: string; name: string; off: boolean } }, note: string) {
    try {
      info.value!.judge = await put<JudgeView>("/api/lark/my-capture/judge", patch);
      toast(note, "ok");
    } catch (e) {
      toast((e as Error).message, "error");
    }
  }
  /** 模型判的这一条，该不该照那条规则来（POST /api/lark/my-capture/judged）。成了给 true。 */
  async function sayApplies(r: Pick<NotKept, "kind" | "target" | "messageId" | "rule">, applies: boolean, note: string): Promise<boolean> {
    try {
      const { gone, proposed } = await post<{ gone: boolean; proposed: boolean }>("/api/lark/my-capture/judged", { kind: r.kind, target: r.target, messageId: r.messageId, rule: r.rule, applies });
      toast(gone ? "记下了；这一条在飞书里已经读不到，补不回来" : note, gone ? "error" : "ok");
      if (proposed) toast("这条规则判错三次了，提议了一种改写，在“提议”里看看", "ok");
      return true;
    } catch (e) {
      toast((e as Error).message, "error");
      return false;
    }
  }
  const names = computed(() => ({ ...Object.fromEntries((chats.value ?? []).map((c) => [c.chatId, c.name])), ...info.value?.names }));
  return { info, failed, load, chats, chatsFailed, listing, listChats, changed, decide, saveRule, chooseJudge, sayApplies, editing, names, tab, team, goto };
}
export type MyMaterial = ReturnType<typeof create>;
const KEY: InjectionKey<MyMaterial> = Symbol("my-material");
export function provideMyMaterial(): MyMaterial {
  const m = create();
  provide(KEY, m);
  return m;
}
export const useMyMaterial = () => inject(KEY)!;
