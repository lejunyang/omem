<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { kindOn } from "../../../../lib/caps";
import HelpText from "../../../../ui/HelpText.vue";
import Icon from "../../../../ui/Icon.vue";
import Skeleton from "../../../../ui/Skeleton.vue";
import UiSelect from "../../../../ui/UiSelect.vue";
import VirtualList from "../../../../ui/VirtualList.vue";
import { because, COLLECT, collectLabel, draftOf, followOption, kindLabel, SCOPE, scopeLabel, type Collect, type MyChat, type Scope } from "../../lib/my-material";
import { useMyMaterial } from "../../lib/use-my-material";

/**
 * 最近的会话：现在怎么处理、谁能看到、因为什么，逐个改，能恢复成按规则和默认。清单是现问飞书的，只有名字和属性，不看里面说了
 * 什么；单独设过、但不在最近里的会话接在后面。
 */
const { info, chats, chatsFailed, listing, listChats, decide, editing } = useMyMaterial();
const find = ref(""), busy = ref("");
type Row = { id: string; name: string; chat: MyChat | null; collect: Collect | null; scope: Scope | null };
const rows = computed<Row[]>(() => {
  const own = new Map(info.value!.settings.filter((s) => s.kind === "chat").map((s) => [s.target, s])), listed = new Set((chats.value ?? []).map((c) => c.chatId));
  const row = (id: string, name: string, chat: MyChat | null) => ({ id, name, chat, collect: own.get(id)?.collect ?? null, scope: own.get(id)?.scope ?? null });
  return [...(chats.value ?? []).map((c) => row(c.chatId, c.name, c)), ...[...own.values()].filter((s) => !listed.has(s.target)).map((s) => row(s.target, s.name || "没有名字的会话", null))];
});
const shown = computed(() => { const f = find.value.trim().toLowerCase(); return f ? rows.value.filter((r) => r.name.toLowerCase().includes(f)) : rows.value; });
const collectOptions = (r: Row) => [followOption(r.chat?.collect ?? null, r.chat ? collectLabel(r.chat.collect.value) : ""), ...COLLECT];
const scopeOptions = (r: Row) => [followOption(r.chat?.scope ?? null, r.chat ? scopeLabel(r.chat.scope.value) : ""), ...SCOPE];
const ruleOf = (id: string) => info.value!.rules.find((r) => r.id === id);
/** 两项各自因为什么；一样的只写一次。 */
function why(r: Row) {
  if (!r.chat) return [];
  const { collect, scope } = r.chat, rule = (d: MyChat["collect"] | MyChat["scope"]) => (d.by === "rule" ? ruleOf(d.rule) : undefined);
  const everyone = collect.by === "rule" && collect.everyone && info.value!.reads.host;
  const parts = [{ what: "怎么处理", text: because(collect, !!r.collect), rule: rule(collect), everyone }, { what: "谁能看到", text: because(scope, !!r.scope), rule: rule(scope), everyone: false }];
  return parts[0].text === parts[1].text ? [{ ...parts[0], what: "" }] : parts;
}
async function set(r: Row, patch: { collect?: Collect | null; scope?: Scope | null }) {
  busy.value = r.id;
  const note = patch.collect === "skip" ? "以后不采集了；以前采集的还在" : patch.collect ? `以后${collectLabel(patch.collect)}` : patch.scope ? `${scopeLabel(patch.scope)}，以前采集的也一起改了`
    : patch.collect === null ? "“怎么处理”恢复成按规则和默认" : "“谁能看到”恢复成按规则和默认；已经是仅私下的不会自动放开";
  await decide(r.id, { name: r.name, ...patch }, note);
  busy.value = "";
}
onMounted(() => { if (!chats.value && !listing.value && info.value!.reads.connected && kindOn("chats")) void listChats(); });
</script>

<template>
  <section v-if="kindOn('chats')" class="card set-card">
    <header class="set-card-head">
      <div class="set-card-title">
        <h3 class="set-title">最近的会话</h3>
        <label v-if="rows.length > 6" class="find"><Icon name="search" :size="13" /><input v-model="find" placeholder="搜名字" aria-label="搜会话的名字" /></label>
        <button v-if="chats" type="button" class="btn ghost sm" :disabled="listing" @click="listChats"><Icon name="refresh" :size="13" />{{ listing ? "正在问飞书…" : "刷新" }}</button>
      </div>
      <HelpText>飞书现在列出来的最近会话，只看名字和属性，不看里面说了什么。单独设过的先于规则。</HelpText>
    </header>
    <div v-if="!info!.reads.connected" class="set-pad small muted">连上飞书以后，这里列出你最近的会话。</div>
    <div v-else-if="chatsFailed" class="set-pad small">
      <span class="warn-text">没列出来：{{ chatsFailed }}</span>
      <div class="row wrap"><button type="button" class="btn sm" :disabled="listing" @click="listChats">再试一次</button><router-link v-if="!info!.reads.host" to="/account?provider=lark">去看飞书的连接</router-link></div>
    </div>
    <div v-if="listing && !chats && !chatsFailed" class="set-pad" aria-label="正在问飞书有哪些会话"><Skeleton :rows="5" /></div>
    <div v-else-if="chats && !rows.length" class="set-pad small muted">最近没有会话。</div>
    <div v-else-if="rows.length && !shown.length" class="set-pad small muted">没有名字对得上的会话。</div>
    <div v-if="shown.length" class="scroller" :class="{ stale: listing }">
      <div class="cols small muted" aria-hidden="true"><span>会话</span><span>怎么处理</span><span>谁能看到</span></div>
      <VirtualList :items="shown" :item-key="(r) => r.id" :estimate="62">
        <template #default="{ item: r }">
          <div class="chat" :aria-busy="busy === r.id">
            <div class="what">
              <span class="name ellipsis" :title="r.name">{{ r.name }}</span>
              <span class="small muted meta">
                <span v-if="r.chat">{{ kindLabel(r.chat.kind) }}</span><span v-else>{{ chats ? "单独设过的，不在最近的会话里" : "单独设过的" }}</span>
                <span v-if="r.chat?.muted">免打扰</span><span v-if="r.chat?.external">有外部成员</span>
                <span v-if="r.chat && !r.chat.on" class="warn-text">这类没打开，现在不读</span>
                <template v-else>
                  <span v-for="w in why(r)" :key="w.what">{{ w.what ? `${w.what}：` : "" }}<button v-if="w.rule" type="button" class="lnk" @click="editing = draftOf(w.rule)">{{ w.text }}</button><router-link v-else-if="w.everyone" to="/settings?card=capture-rules">{{ w.text }}</router-link><template v-else>{{ w.text }}</template></span>
                </template>
              </span>
            </div>
            <UiSelect :model-value="r.collect ?? ''" size="sm" width="100%" :disabled="!!busy" :aria-label="`${r.name}怎么处理`" :options="collectOptions(r)" @change="(v) => set(r, { collect: v || null })" />
            <UiSelect :model-value="r.scope ?? ''" size="sm" width="100%" :disabled="!!busy" :aria-label="`${r.name}谁能看到`" :options="scopeOptions(r)" @change="(v) => set(r, { scope: v || null })" />
          </div>
        </template>
      </VirtualList>
    </div>
  </section>
</template>

<style scoped>
.find { display: inline-flex; align-items: center; gap: 5px; height: 28px; padding: 0 8px; border: 1px solid var(--line-strong); border-radius: 7px; color: var(--muted); }
.find input { width: 120px; min-width: 0; padding: 0; border: 0; outline: 0; background: none; color: var(--ink); font: inherit; font-size: 13px; }
.find:focus-within { border-color: var(--accent); }
.scroller { max-height: 560px; overflow-y: auto; border-top: 1px solid var(--line); }
.scroller.stale { opacity: 0.65; }
.cols, .chat { display: grid; grid-template-columns: minmax(0, 1fr) 190px 150px; align-items: center; gap: 6px 12px; padding: 9px 18px; }
.cols { position: sticky; top: 0; z-index: 1; padding-top: 6px; padding-bottom: 6px; border-bottom: 1px solid var(--line); background: var(--panel); }
.chat { border-bottom: 1px solid var(--line); }
.what { display: grid; gap: 1px; min-width: 0; }
.name { font-size: 14px; }
.meta { display: flex; flex-wrap: wrap; gap: 0; overflow-wrap: anywhere; }
.meta > span + span::before { content: "·"; margin: 0 5px; color: var(--muted); }
.meta .lnk { text-align: left; }
@media (max-width: 720px) {
  .cols { display: none; }
  .chat { grid-template-columns: repeat(2, minmax(0, 1fr)); padding: 10px 14px; }
  .what { grid-column: 1 / -1; }
}
</style>
