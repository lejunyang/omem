<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { get, put } from "../../../../api";
import { toast } from "../../../../store";
import HelpText from "../../../../ui/HelpText.vue";
import Icon from "../../../../ui/Icon.vue";
import UiCheckbox from "../../../../ui/UiCheckbox.vue";
import UiSelect from "../../../../ui/UiSelect.vue";
import { COLLECT, collectLabel, SCOPE, scopeLabel, SETTING_KIND, type Collect, type Scope, type Setting } from "../../lib/my-material";
import { useMyMaterial } from "../../lib/use-my-material";

/** 单独设过的文档、文件夹、知识库（贴链接就能加），和“不采集我的个人文档库”这一个开关（GET/PUT /api/lark/doc-capture）。 */
const { info, decide } = useMyMaterial();
const docs = computed(() => info.value!.settings.filter((s) => s.kind !== "chat"));
const library = ref<boolean | null>(null), busy = ref(false);
const link = ref(""), collect = ref<Collect | "">("skip"), scope = ref<Scope | "">("");
const FOLLOW = { value: "" as const, label: "按规则和默认", hint: "不单独设" };

async function skipLibrary(v: boolean) {
  busy.value = true;
  try {
    library.value = (await put<{ capture: { skipLibrary: boolean } }>("/api/lark/doc-capture", { skipLibrary: v })).capture.skipLibrary;
    toast(v ? "个人文档库里的不再采集；以前采集的还在" : "个人文档库里的也会采集", "ok");
  } catch (e) {
    toast((e as Error).message, "error");
  }
  busy.value = false;
}
async function add() {
  busy.value = true;
  const patch = { ...(collect.value ? { collect: collect.value } : {}), ...(scope.value ? { scope: scope.value } : {}) };
  if (await decide(link.value.trim(), patch, "设好了")) link.value = "";
  busy.value = false;
}
async function set(s: Setting, patch: { collect?: Collect | null; scope?: Scope | null }) {
  busy.value = true;
  await decide(s.url, patch, patch.collect ? `以后${collectLabel(patch.collect)}` : patch.scope ? `谁能看到：${scopeLabel(patch.scope)}` : "恢复成按规则和默认");
  busy.value = false;
}
onMounted(async () => {
  library.value = (await get<{ capture: { skipLibrary: boolean } }>("/api/lark/doc-capture").catch(() => null))?.capture.skipLibrary ?? null;
});
</script>

<template>
  <section class="card set-card">
    <header class="set-card-head">
      <h3 class="set-title">单独设的文档、文件夹和知识库</h3>
      <HelpText>知识库页面连同它下面的，文件夹连同里面的。只管 omem 自动采集的；你亲手发给助手读的照常读。</HelpText>
    </header>
    <div v-if="library !== null" class="set-row">
      <div class="set-row-text"><div class="set-row-label">不采集我的个人文档库</div><div class="set-row-hint">飞书“我的文档库”里的，哪天打开过也不采集</div></div>
      <div class="set-row-ctl"><UiCheckbox :model-value="library" switch size="sm" :disabled="busy" aria-label="不采集我的个人文档库" @change="skipLibrary" /></div>
    </div>
    <div v-for="s in docs" :key="s.kind + s.target" class="set-pad doc">
      <div class="what">
        <a class="ellipsis" :href="s.url" target="_blank" rel="noopener noreferrer" :title="s.name || s.url">{{ s.name || s.url }}</a>
        <span class="small muted">{{ SETTING_KIND[s.kind] }}</span>
      </div>
      <UiSelect :model-value="s.collect ?? ''" size="sm" width="100%" :disabled="busy" :aria-label="`${s.name || s.url}怎么处理`" :options="[FOLLOW, ...COLLECT]" @change="(v) => set(s, { collect: v || null })" />
      <UiSelect :model-value="s.scope ?? ''" size="sm" width="100%" :disabled="busy" :aria-label="`${s.name || s.url}谁能看到`" :options="[FOLLOW, ...SCOPE]" @change="(v) => set(s, { scope: v || null })" />
      <button type="button" class="btn ghost sm icon" :disabled="busy" :aria-label="`${s.name || s.url}不再单独设`" title="不再单独设，按规则和默认" @click="set(s, { collect: null, scope: null })"><Icon name="x" :size="14" /></button>
    </div>
    <form class="set-pad doc" @submit.prevent="add">
      <input v-model="link" class="input sm what" type="url" placeholder="贴文档、知识库或文件夹的链接" aria-label="文档、知识库或文件夹的链接" :disabled="busy" />
      <UiSelect v-model="collect" size="sm" width="100%" aria-label="新加的怎么处理" :options="[FOLLOW, ...COLLECT]" />
      <UiSelect v-model="scope" size="sm" width="100%" aria-label="新加的谁能看到" :options="[FOLLOW, ...SCOPE]" />
      <button class="btn sm icon" type="submit" aria-label="加上" title="加上" :disabled="busy || !link.trim() || (!collect && !scope)"><Icon name="plus" :size="14" /></button>
    </form>
  </section>
</template>

<style scoped>
.doc { grid-template-columns: minmax(0, 1fr) 190px 150px 30px; align-items: center; gap: 6px 12px; }
.what { display: grid; gap: 1px; min-width: 0; font-size: 14px; }
@media (max-width: 720px) {
  .doc { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) 30px; }
  .doc > .what { grid-column: 1 / -1; }
}
</style>
