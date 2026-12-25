<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { get, put } from "../../../../api";
import { kindOn } from "../../../../lib/caps";
import { toast } from "../../../../store";
import HelpText from "../../../../ui/HelpText.vue";
import UiCheckbox from "../../../../ui/UiCheckbox.vue";
import UiSelect from "../../../../ui/UiSelect.vue";
import { COLLECT, collectLabel, newDraft, newRow, scopeLabel, type ChatPolicy, type Collect, type Kind, type Read } from "../../lib/my-material";
import { useMyMaterial } from "../../lib/use-my-material";

/**
 * 每种类型一行：默认怎么处理、谁能看到。成员自己开关、自己选（GET/PUT /api/lark/chat-policies、
 * PUT /api/auth/connections/lark/capture）；实例主人的在 设置 → 采集 里定，这里只写着现在是什么。
 */
const { info, changed, editing } = useMyMaterial();
const reads = computed(() => info.value!.reads);

type Sub = { kind: Kind; policy: ChatPolicy; label: string; hint?: string };
const PARTS: { read: Read; label: string; hint: string; feature: string; kind?: Kind; subs?: Sub[] }[] = [
  { read: "group", label: "群聊", hint: "你所在的群，每次读最近活跃的几十个", feature: "群聊消息", subs: [
    { kind: "group", policy: "group", label: "群" }, { kind: "topic", policy: "topic", label: "话题群", hint: "按话题回复的群" }] },
  { read: "p2p", label: "单聊", hint: "你和别人的私聊；和 omem 机器人的对话不采集", feature: "单聊消息", subs: [
    { kind: "p2p", policy: "p2p", label: "和同事的单聊" }, { kind: "bot", policy: "bot", label: "机器人发来的通知", hint: "审批、告警、工单助手这类应用发的" }] },
  { read: "docs", kind: "doc", label: "文档", hint: "你最近打开过的飞书文档，连同它们链接的", feature: "文档与知识库" },
  { read: "calendar", kind: "event", label: "日程", hint: "昨天到未来一周的", feature: "日程" },
  { read: "minutes", kind: "meeting", label: "妙记", hint: "你参加的会议的总结、待办和逐字稿", feature: "妙记与会议" },
];
/** 主人的这几类在设置里哪张卡片上开关；日程和妙记没有开关，不想采集就加一条规则。 */
const SETTING: Partial<Record<Read, string>> = { group: "/settings?card=lark-capture", p2p: "/settings?card=lark-capture", docs: "/settings?card=lark-recent-docs" };
const parts = computed(() => PARTS.filter((p) => !p.subs || kindOn("chats")));
const on = (read: Read) => reads.value.on.includes(read);
const granted = (read: Read) => reads.value.granted.includes(read);

const policies = ref<{ defaults: Record<ChatPolicy, Collect>; own: Partial<Record<ChatPolicy, Collect>> } | null>(null);
const optionsOf = (k: ChatPolicy) => [{ value: "" as const, label: `${collectLabel(policies.value!.defaults[k])}（默认）`, hint: "跟着 omem 主人设的来" }, ...COLLECT];
const busy = ref(false);
async function save(run: () => Promise<unknown>, note: string) {
  busy.value = true;
  try {
    await run();
    toast(note, "ok");
    await changed();
  } catch (e) {
    toast((e as Error).message, "error");
  }
  busy.value = false;
}
const setRead = (p: { read: Read; label: string }, v: boolean) =>
  save(() => put("/api/auth/connections/lark/capture", { [p.read]: v }), v ? `开始采集${p.label}，从下一轮起` : `不再采集${p.label}；以前采集的还在`);
const setPolicy = (kind: ChatPolicy, label: string, policy: Collect | "") =>
  save(async () => { policies.value = await put("/api/lark/chat-policies", { kind, policy: policy || null }); }, `${label}：${policy ? collectLabel(policy) : "跟着默认"}。从下一批新消息起`);
/** 谁能看到没有按类型的开关：换一档就是加一条这一类的规则。 */
const byRule = (kind: Kind | "muted") => { editing.value = newDraft({ rows: [kind === "muted" ? newRow("muted") : { ...newRow("kind"), ids: [kind] }] }); };
onMounted(async () => {
  if (!reads.value.host) policies.value = await get<NonNullable<typeof policies.value>>("/api/lark/chat-policies").catch(() => null);
});
</script>

<template>
  <section class="card set-card">
    <header class="set-card-head">
      <div class="set-card-title"><h3 class="set-title">按类型的默认</h3></div>
      <HelpText v-if="reads.host">这些默认值也管成员没自己选的那几类，在 设置 → 采集 里改。只想改你自己的，加一条规则。</HelpText>
      <HelpText v-else>没单独设、你的规则也没说到的，按这里来。{{ info!.everyone.some((r) => r.enabled) ? "你选过的先于全局规则，写着“默认”的在它后面。" : "" }}改了从下一批新内容起生效，已经采集的不变。</HelpText>
    </header>
    <p v-if="reads.host && kindOn('chats') && (!on('group') || reads.subscribed)" class="set-pad note small">{{ on("group") ? "现在只读你订阅的会话，没订阅的不管设成什么都不读。" : "现在没有打开消息采集，会话都不读。" }}<router-link to="/settings?card=lark-capture">去 设置 → 采集 改</router-link></p>
    <div class="set-pad head small muted" aria-hidden="true"><span>类型</span><span>怎么处理</span><span>谁能看到</span></div>
    <template v-for="p in parts" :key="p.read">
    <div class="set-pad part">
      <div class="line">
        <div class="what">
          <strong>{{ p.label }}</strong>
          <span class="small muted">{{ p.hint }}</span>
          <span v-if="!granted(p.read) && reads.connected" class="small warn-text">还没授权“{{ p.feature }}”，<router-link to="/account?provider=lark">去授权</router-link></span>
        </div>
        <div class="how">
          <UiCheckbox v-if="!reads.host" :model-value="on(p.read)" switch size="sm" :disabled="busy || !granted(p.read)" :aria-label="`采集${p.label}`" @change="(v) => setRead(p, v)">{{ on(p.read) ? "采集" : "不采集" }}</UiCheckbox>
          <span v-else class="fixed">{{ on(p.read) ? "采集" : "不采集" }}<router-link v-if="SETTING[p.read]" :to="SETTING[p.read]!" class="small">去设置改</router-link></span>
        </div>
        <div v-if="p.kind" class="who"><span class="lab small muted">谁能看到</span>{{ scopeLabel(info!.scopes[p.kind]) }}<button type="button" class="lnk small" :aria-label="`给${p.label}换一档，加一条规则`" @click="byRule(p.kind)">加规则改</button></div>
      </div>
      <div v-for="s in p.subs ?? []" :key="s.policy" class="line sub" :class="{ off: !on(p.read) }">
        <div class="what"><span>{{ s.label }}</span><span v-if="s.hint" class="small muted">{{ s.hint }}</span></div>
        <div class="how">
          <UiSelect v-if="policies" :model-value="policies.own[s.policy] ?? ''" size="sm" width="100%" :disabled="busy || !on(p.read)" :aria-label="`${s.label}怎么处理`" :options="optionsOf(s.policy)" @change="(v) => setPolicy(s.policy, s.label, v)" />
          <span v-else class="fixed">{{ collectLabel(info!.defaults[s.policy]) }}</span>
        </div>
        <div class="who"><span class="lab small muted">谁能看到</span>{{ scopeLabel(info!.scopes[s.kind]) }}<button type="button" class="lnk small" :aria-label="`给${s.label}换一档，加一条规则`" @click="byRule(s.kind)">加规则改</button></div>
      </div>
    </div>
    <!-- 免打扰排在两类会话后面：它盖过它们的类型。 -->
    <div v-if="p.read === 'p2p'" class="set-pad part">
      <div class="line" :class="{ off: !on('group') && !on('p2p') }">
        <div class="what"><strong>免打扰的会话</strong><span class="small muted">你在飞书里设了免打扰的群和单聊，先于它的类型</span></div>
        <div class="how">
          <UiSelect v-if="policies" :model-value="policies.own.muted ?? ''" size="sm" width="100%" :disabled="busy || (!on('group') && !on('p2p'))" aria-label="免打扰的会话怎么处理" :options="optionsOf('muted')" @change="(v) => setPolicy('muted', '免打扰的会话', v)" />
          <span v-else class="fixed">{{ collectLabel(info!.defaults.muted) }}</span>
        </div>
        <div class="who"><span class="lab small muted">谁能看到</span><span class="muted">按它的类型</span><button type="button" class="lnk small" aria-label="给免打扰的会话换一档，加一条规则" @click="byRule('muted')">加规则改</button></div>
      </div>
    </div>
    </template>
  </section>
</template>

<style scoped>
.note { margin: 0; color: var(--ink-2); }
.head, .line { display: grid; grid-template-columns: minmax(0, 1fr) 190px 150px; align-items: center; gap: 4px 16px; }
.head { padding-top: 7px; padding-bottom: 7px; }
.part { gap: 10px; }
.what { display: grid; gap: 1px; min-width: 0; font-size: 14px; overflow-wrap: anywhere; }
.what strong { font-weight: 600; }
.sub { padding-left: 16px; }
.line.off > .what, .line.off > .who { color: var(--muted); }
.how { display: flex; align-items: center; min-width: 0; font-size: 13.5px; }
.fixed, .who { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 10px; min-width: 0; font-size: 13.5px; }
.lab { display: none; }
@media (max-width: 720px) {
  .head { display: none; }
  .line { grid-template-columns: minmax(0, 1fr) auto; }
  .sub { grid-template-columns: minmax(0, 1fr); padding-left: 12px; border-left: 2px solid var(--line); }
  .line > .who { grid-column: 1 / -1; }
  .lab { display: inline; }
}
</style>
