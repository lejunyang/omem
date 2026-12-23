<script setup lang="ts">
import { computed, ref } from "vue";
import Icon from "../../../../ui/Icon.vue";
import UiCheckbox from "../../../../ui/UiCheckbox.vue";
import SetCard from "../../../settings/components/SetCard.vue";
import StandardEditor from "./StandardEditor.vue";
import type { Settings } from "../../lib/settings";
import { toneClass, whoText, type Standard, type Standards, type Trial } from "../../lib/signals";

/** 什么情况给提醒：插件给的有哪几种，不要的关掉；团队自己的一条条写。每改一处就存。 */
const props = defineProps<{ settings: Settings; busy: boolean; save: (standards: Standards) => Promise<boolean>; trial: (s: Standard) => Promise<Trial> }>();
const own = computed(() => props.settings.standards.own), off = computed(() => props.settings.standards.off);
const editing = ref<Standard | null>(null);
const add = () => { editing.value = { id: `s${Date.now().toString(36)}`, name: "", tone: "warn", who: "stage", when: null, ask: null }; };
const toggle = (key: string, on: boolean) => void props.save({ own: own.value, off: on ? off.value.filter(k => k !== key) : [...off.value, key] });
async function keep(s: Standard) {
  const at = own.value.findIndex(x => x.id === s.id);
  if (await props.save({ own: at < 0 ? [...own.value, s] : own.value.map(x => (x.id === s.id ? s : x)), off: off.value })) editing.value = null;
}
function move(i: number, by: number) {
  const next = [...own.value];
  [next[i], next[i + by]] = [next[i + by], next[i]];
  void props.save({ own: next, off: off.value });
}
const remove = (s: Standard) => void props.save({ own: own.value.filter(x => x.id !== s.id), off: off.value });
</script>

<template>
  <SetCard title="提醒的标准">
    <template #help>什么情况要在需求上给一个提醒，由外部系统的插件和团队自己定，omem 不替你们判断。都没有时，页面上只有阶段和停了几天。</template>

    <section class="set-pad" aria-label="插件给的">
      <h4 class="section-title">插件给的</h4>
      <p v-if="!settings.signals.given.length" class="muted small">现在的单子没有插件会给提醒。</p>
      <div v-for="g in settings.signals.given" :key="g.key" class="given">
        <span class="name">{{ g.label }}<span class="muted"> · {{ g.source }}的{{ g.object }}</span></span>
        <UiCheckbox :model-value="!off.includes(g.key)" switch size="sm" :disabled="busy" :aria-label="`${g.source}的“${g.label}”`" @change="on => toggle(g.key, on)" />
      </div>
      <p v-for="p in settings.signals.problems" :key="p.object + p.error" class="small problem">{{ p.count }} 张{{ p.object }}没问到提醒（{{ p.source }}）：{{ p.error }}</p>
    </section>

    <section class="set-pad" aria-label="团队自己的">
      <h4 class="section-title">团队自己的</h4>
      <p v-if="!own.length && !editing" class="muted small">还没有。例如“停太久”：在一个阶段停了至少 5 个工作日。</p>
      <template v-for="(s, i) in own" :key="s.id">
        <StandardEditor v-if="editing?.id === s.id" :standard="s" :options="settings.signals" :busy="busy" :trial="trial" @save="keep" @close="editing = null" />
        <div v-else class="own">
          <span class="badge" :class="toneClass(s.tone)">{{ s.name }}</span>
          <span class="what">{{ settings.signals.texts[s.id] }}<span class="muted"> · {{ whoText(s) }}</span></span>
          <span class="acts">
            <button type="button" class="btn ghost sm icon" :disabled="busy || !i" :aria-label="`“${s.name}”往上`" title="往上" @click="move(i, -1)"><Icon name="down" :size="13" class="up" /></button>
            <button type="button" class="btn ghost sm icon" :disabled="busy || i === own.length - 1" :aria-label="`“${s.name}”往下`" title="往下" @click="move(i, 1)"><Icon name="down" :size="13" /></button>
            <button type="button" class="btn ghost sm" :aria-label="`改“${s.name}”`" @click="editing = s">改</button>
            <button type="button" class="btn ghost sm icon" :disabled="busy" :aria-label="`去掉“${s.name}”`" title="去掉" @click="remove(s)"><Icon name="trash" :size="13" /></button>
          </span>
        </div>
      </template>
      <StandardEditor v-if="editing && !own.some(s => s.id === editing!.id)" :standard="editing" :options="settings.signals" :busy="busy" :trial="trial" @save="keep" @close="editing = null" />
      <div v-else><button type="button" class="btn ghost sm" :disabled="own.length >= 20" @click="add"><Icon name="plus" :size="13" />加一条</button></div>
      <p v-if="own.some(s => s.ask)" class="muted small">写成一句话的，几分钟内会对没结束的需求判一遍。{{ settings.signals.canAsk ? "" : "还没有配置决策模型，现在不会判。" }}</p>
    </section>
  </SetCard>
</template>

<style scoped>
.section-title { margin: 0; }
.set-pad p { margin: 0; }
.given, .own { display: grid; align-items: center; gap: 4px 12px; min-width: 0; font-size: 13.5px; }
.given { grid-template-columns: minmax(0, 1fr) auto; padding: 2px 0; }
.own { grid-template-columns: auto minmax(0, 1fr) auto; padding: 4px 0; }
.name, .what { min-width: 0; overflow-wrap: anywhere; }
.acts { display: flex; }
.up { transform: rotate(180deg); }
.problem { color: var(--warn); overflow-wrap: anywhere; }
@media (max-width: 640px) {
  .own { grid-template-columns: minmax(0, 1fr) auto; }
  .own > .badge { justify-self: start; }
  .own > .what { grid-column: 1 / -1; grid-row: 2; }
}
</style>
