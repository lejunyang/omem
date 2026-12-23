<script setup lang="ts">
import { computed, ref } from "vue";
import { fmtTime, state } from "../../../store";
import Icon from "../../../ui/Icon.vue";
import UiCheckbox from "../../../ui/UiCheckbox.vue";
import UiSelect from "../../../ui/UiSelect.vue";
import SetCard from "../../settings/components/SetCard.vue";
import type { Named, Settings, Source } from "../lib/settings";

/** 来源：订阅哪些单子、用谁的登录读。只读，不回写。 */
export type SourceBody = { provider: string; target: string; readBy: string; enabled: boolean };
const props = defineProps<{ settings: Settings; busy: boolean; save: (body: SourceBody) => Promise<boolean>; pull: (s: Source) => Promise<void> }>();

const adding = ref(false), draft = ref({ provider: "", target: "", readBy: "" });
const provider = computed(() => props.settings.providers.find(p => p.id === draft.value.provider));
const readerOptions = (list: Named[]) => list.map(r => ({ value: r.id, label: r.id === state.me?.id ? `${r.name}（你自己）` : r.name }));
/** 现在用的那个人即使不能再选，也还写在选择框里。 */
const readersOf = (s: Source) => {
  const list = props.settings.providers.find(p => p.id === s.provider)?.readers ?? [];
  return readerOptions(list.some(r => r.id === s.readBy.id) ? list : [...list, s.readBy]);
};
function choose(id: string) {
  const readers = props.settings.providers.find(p => p.id === id)?.readers ?? [];
  draft.value = { ...draft.value, provider: id, readBy: (readers.find(r => r.id === state.me?.id) ?? readers[0])?.id ?? "" };
}
function start() {
  choose(props.settings.providers[0].id);
  draft.value.target = "";
  adding.value = true;
}
async function add() {
  if (await props.save({ ...draft.value, target: draft.value.target.trim(), enabled: true })) adding.value = false;
}
const change = (s: Source, patch: Partial<SourceBody>) => props.save({ provider: s.provider, target: s.target, readBy: s.readBy.id, enabled: s.enabled, ...patch });
</script>

<template>
  <SetCard title="来源">
    <template #aside><button v-if="settings.providers.length && !adding" type="button" class="btn ghost sm" @click="start"><Icon name="plus" :size="13" />加来源</button></template>
    <template #help>订阅外部系统里的哪些单子，由启用的插件提供。只读，omem 不改外部的单子。这些单子的标题、阶段、负责人，进得去这个空间的人都能看到。</template>

    <p v-if="!settings.providers.length" class="set-link muted">现在没有能订阅的来源：要先由实例的主人启用一个提供外部单子的插件。</p>
    <p v-else-if="!settings.sources.length && !adding" class="set-link muted">还没有来源。</p>

    <form v-if="adding" class="set-pad" @submit.prevent="add">
      <div class="fields">
        <div class="field"><span>读什么</span>
          <UiSelect :model-value="draft.provider" aria-label="读什么" :options="settings.providers.map(p => ({ value: p.id, label: p.label }))" @change="choose" />
        </div>
        <label class="field"><span>哪一个{{ provider?.targetHint ? `：${provider.targetHint}` : "" }}</span>
          <input v-model="draft.target" class="input" maxlength="500" required aria-label="哪一个" />
        </label>
        <div class="field"><span>用谁的登录读</span>
          <UiSelect v-if="provider?.readers.length" v-model="draft.readBy" aria-label="用谁的登录读" :options="readerOptions(provider.readers)" />
          <span v-else class="hint">还没有能用的登录。先在 <router-link to="/account">账号页</router-link> 登录这个系统；要用别人的，请那个人在他的账号页把登录借给你。</span>
        </div>
      </div>
      <p class="hint">这些单子的标题、阶段、负责人，进得去这个空间的人都能看到。</p>
      <div class="row end">
        <button type="button" class="btn ghost sm" @click="adding = false">取消</button>
        <button class="btn primary sm" :disabled="busy || !draft.target.trim() || !draft.readBy">加上</button>
      </div>
    </form>

    <div v-for="s in settings.sources" :key="s.id" class="set-pad source" :class="{ off: !s.enabled }">
      <div class="head">
        <strong>{{ s.label }}「{{ s.target }}」</strong>
        <span class="muted">{{ s.items }} 件 · {{ s.syncedAt ? `上次同步到内容 ${fmtTime(s.syncedAt)}` : "还没同步到内容" }} · {{ s.setBy.name }}设的</span>
      </div>
      <p v-if="s.problem" class="problem" role="status">{{ s.problem }}</p>
      <div class="ctl">
        <span class="row"><span class="small muted">用谁的登录读</span><UiSelect :model-value="s.readBy.id" size="sm" width="170px" :disabled="busy" aria-label="用谁的登录读" :options="readersOf(s)" @change="v => change(s, { readBy: v })" /></span>
        <UiCheckbox :model-value="s.enabled" switch size="sm" :disabled="busy" @change="v => change(s, { enabled: v })">{{ s.enabled ? "定时同步" : "停用了，读到的单子留着" }}</UiCheckbox>
        <button type="button" class="btn sm" :disabled="busy || !s.enabled" @click="pull(s)"><Icon name="refresh" :size="13" />立刻同步</button>
      </div>
    </div>
  </SetCard>
</template>

<style scoped>
.fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 230px), 1fr)); gap: 12px 20px; align-items: start; }
.hint { font-size: 12.5px; color: var(--muted); margin: 0; }
.end { justify-content: flex-end; }
.head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 12px; min-width: 0; font-size: 12.5px; }
.head strong { font-size: 14px; font-weight: 550; overflow-wrap: anywhere; }
.source.off strong { color: var(--muted); }
.problem { margin: 0; font-size: 13px; color: var(--danger); }
.ctl { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 18px; font-size: 13px; }
.ctl .row > span { flex: none; }
.ctl .btn { margin-left: auto; }
@media (max-width: 640px) { .ctl .btn { margin-left: 0; } }
</style>
