<script setup lang="ts">
import { computed, onMounted } from "vue";
import HelpText from "../../../../ui/HelpText.vue";
import Icon from "../../../../ui/Icon.vue";
import UiSelect from "../../../../ui/UiSelect.vue";
import { kindLabel, sentenceIn } from "../../lib/my-material";
import { useMyMaterial } from "../../lib/use-my-material";

/** 判断一句话规则的模型：现在是哪个、内容发到哪里、换成哪个，和不过模型的会话。没写过一句话规则的不显示。 */
const { info, chats, listing, listChats, chooseJudge } = useMyMaterial();
const judge = computed(() => info.value!.judge), asks = computed(() => info.value!.rules.some((r) => sentenceIn(r.conditions)));
const options = computed(() => judge.value.options.map((o, i) => ({ value: o.key, label: `${o.label}${i ? "" : "（默认）"}`, hint: o.ready ? `发到 ${o.goes.join("、") || "还没设决策模型"}` : "现在用不了" })));
const off = computed(() => Object.entries(judge.value.off));
const pickable = computed(() => (chats.value ?? []).filter((c) => !judge.value.off[c.chatId]).map((c) => ({ value: c.chatId, label: c.name, hint: kindLabel(c.kind) })));
const exempt = (id: string) => chooseJudge({ chat: { id, name: chats.value!.find((c) => c.chatId === id)!.name, off: true } }, "这个会话不再发给模型，只按固定条件");
onMounted(() => { if (asks.value && !chats.value && !listing.value && info.value!.reads.connected) void listChats(); });
</script>

<template>
  <section v-if="asks" class="card set-card">
    <header class="set-card-head">
      <h3 class="set-title">一句话规则用哪个模型判断</h3>
      <HelpText>写了一句话说明的规则，每条新消息、每篇新文档由它判断一次。固定条件先判，不满足的不发给它；文档只发标题和开头几千字。判断的结果在“记录”里，只记编号和把握，不记内容。</HelpText>
    </header>
    <div class="set-row">
      <div class="set-row-text">
        <div class="set-row-label">现在：{{ judge.now.label }}<span v-if="!judge.now.ready" class="badge warn">现在用不了</span></div>
        <div class="set-row-hint">内容会发到：{{ judge.now.goes.join("、") || "还没设决策模型，哪里也不发" }}。<template v-if="!judge.now.ready">没有模型可用时，新内容先停一小时，之后按没有这条规则采集，标上“还没判过”，不给团队看。</template></div>
      </div>
      <div v-if="judge.options.length > 1" class="set-row-ctl"><UiSelect :model-value="judge.now.key" size="sm" width="230px" aria-label="用哪个模型判断" :options="options" @change="(use) => chooseJudge({ use: use === judge.options[0].key ? null : use }, '从新内容开始用它判断')" /></div>
    </div>
    <div class="set-row block">
      <div class="set-row-text">
        <div class="set-row-label">不过模型的会话</div>
        <div class="set-row-hint">这些会话里的话从不发给模型，一句话规则在那里不起作用，只按固定条件处理。</div>
      </div>
      <div class="off">
        <span v-for="[id, name] in off" :key="id" class="chip"><span class="ellipsis" :title="name">{{ name || "一个会话" }}</span><button type="button" :aria-label="`${name || '这个会话'}恢复由模型判断`" title="恢复由模型判断" @click="chooseJudge({ chat: { id, name, off: false } }, '恢复由模型判断')"><Icon name="x" :size="11" /></button></span>
        <UiSelect :model-value="null" size="sm" width="210px" :placeholder="listing && !chats ? '正在问飞书…' : '从最近的会话里加…'" aria-label="加一个不过模型的会话" :search-at="8" :disabled="!pickable.length" :options="pickable as { value: string | null; label: string; hint?: string }[]" @change="(v) => v && exempt(v)" />
      </div>
    </div>
  </section>
</template>

<style scoped>
.set-row-label .badge { margin-left: 6px; }
.set-row-hint { overflow-wrap: anywhere; }
.off { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; min-width: 0; }
.chip { display: inline-flex; align-items: center; gap: 4px; min-width: 0; max-width: 240px; padding: 3px 4px 3px 9px; border: 1px solid var(--line); border-radius: 999px; background: var(--panel); font-size: 12.5px; }
.chip > span { flex: 1; min-width: 0; }
.chip button { display: grid; place-items: center; width: 18px; height: 18px; padding: 0; border: 0; border-radius: 50%; background: none; color: var(--muted); cursor: pointer; }
.chip button:hover { background: var(--hover); color: var(--ink); }
</style>
