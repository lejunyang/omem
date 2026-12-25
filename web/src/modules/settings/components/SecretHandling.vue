<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { confirmDialog } from "../../../lib/dialog";
import { relTime, state, toast } from "../../../store";
import Icon from "../../../ui/Icon.vue";
import UiCheckbox from "../../../ui/UiCheckbox.vue";
import UiSelect from "../../../ui/UiSelect.vue";
import WordTags from "../../../ui/WordTags.vue";
import { redoStatus, startRedo, useMaterialFilters, type Materials, type Redo, type SecretRule } from "../../plugins/lib/materials";
import { useSettings } from "../lib/ctx";
import SetCard from "./SetCard.vue";
import SetRow from "./SetRow.vue";

/**
 * 设置 → 采集 → 处理：账号密码、证件号、银行卡号认出来以后怎么办和哪些不管（`materials.secrets`），现在经过哪些插件，
 * 和把已采集的内容重新处理一遍（docs/v2/context/capture-privacy.md 5.4）。
 */
const { config, saveConfig } = useSettings();
const materials = computed(() => config.value.materials as Materials);
const { filters, secrets, load } = useMaterialFilters();
const on = computed(() => (filters.value ?? []).filter((f) => f.setting.on !== "off"));

const DO = [{ value: "none", label: "不管", hint: "只贴标签" }, { value: "ask", label: "移到团队前问我" }, { value: "mask", label: "打码" }] as const;
const FROM = [{ value: "lark", label: "飞书" }, { value: "web", label: "网页" }, { value: "clip", label: "剪藏" }, { value: "upload", label: "上传" }, { value: "text", label: "贴的文字" }];
const KINDS = [{ value: "chat", label: "聊天" }, { value: "doc", label: "文档和文件" }, { value: "web", label: "网页和剪藏" }, { value: "event", label: "日程" }, { value: "meeting", label: "妙记和会议" }, { value: "note", label: "笔记" }];
const spaces = computed(() => state.spaces.map((s) => ({ value: s.id, label: s.name })));
type Secrets = Materials["secrets"];
/** 局部保存只合并一层：带上整个 secrets，不带插件那部分，它在插件页改。 */
const save = (secrets: Partial<Secrets>, note = "已保存") => saveConfig({ materials: { secrets: { ...materials.value.secrets, ...secrets } } }, note);
const rules = computed(() => materials.value.secrets.rules);
const setRule = (i: number, patch: Partial<SecretRule>) => save({ rules: rules.value.map((r, at) => (at === i ? { ...r, ...patch } : r)) });
const addRule = () => save({ rules: [...rules.value, { spaces: [], from: [], kinds: [], do: "mask", before: false }] }, "加了一条，先选它管哪些");
const except = computed(() => materials.value.secrets.except);
const setExcept = (patch: Partial<Secrets["except"]>) => save({ except: { ...except.value, ...patch } });

// ---- 重新处理 ----
const redo = ref<Redo | null>(null), space = ref(state.space), starting = ref(false);
let timer: ReturnType<typeof setTimeout> | undefined;
async function look() {
  clearTimeout(timer);
  redo.value = (await redoStatus().catch(() => ({ redo: null }))).redo;
  if (redo.value && !redo.value.finishedAt) timer = setTimeout(() => void look(), 2000);
}
async function start() {
  const name = state.spaces.find((s) => s.id === space.value)?.name ?? space.value;
  if (!(await confirmDialog(`把「${name}」里已采集的内容重新处理一遍？`, {
    message: "按现在的设置和插件，一份一份地看。处理过的团队副本从原文重新做；没有原文的从平台重新读，平台上已经没了的恢复不了，做完会列出来。插件判为不采集的会删掉。", okText: "开始",
  }))) return;
  starting.value = true;
  try { await startRedo({ space: space.value }); } catch (e) { toast((e as Error).message, "error"); }
  starting.value = false;
  void look();
}
onMounted(() => { void look(); if (!filters.value) void load(); });
</script>

<template>
  <SetCard id="set-materials-plugins" title="经过哪些插件" :keys="['materials']">
    <template #help>内容保存之前、移到团队空间之前，可以先让插件看一遍：不采集、打码、改谁能看到、贴标签。在 设置 → 插件 的“处理材料”里打开和设置。</template>
    <div class="set-pad small">
      <span v-if="!filters" class="muted">读取中…</span>
      <span v-else-if="!on.length" class="muted">现在没有，内容照原样收。</span>
      <ul v-else class="on"><li v-for="f in on" :key="f.key"><b>{{ f.label }}</b>（{{ f.plugin }}）：{{ f.setting.on === "all" ? "所有内容" : `进 ${f.setting.spaces.length} 个空间的` }}<span v-if="f.hold" class="badge warn">没有响应</span></li></ul>
      <div><RouterLink class="btn ghost sm" to="/settings?tab=plugins">去插件页</RouterLink></div>
    </div>
  </SetCard>

  <SetCard id="set-secrets" title="账号密码、证件号、银行卡号" :keys="['materials']">
    <template #help>认出来的都会贴上标签（含账号或密钥、含证件号、含银行卡号），正文不动，不影响搜索和共享。在材料页点标签，能列出同一个空间里别的。只按固定格式认，不经过模型。想多管一点的，在下面加一条。</template>
    <template v-if="secrets" #aside><RouterLink class="badge" :to="{ path: '/sources', query: { label: '含账号或密钥' } }" title="看当前空间里的">90 天内贴了 {{ secrets }} 份</RouterLink></template>
    <div v-for="(r, i) in rules" :key="i" class="set-pad rule">
      <UiSelect :model-value="r.spaces" multiple size="sm" width="100%" placeholder="所有空间" :aria-label="`第 ${i + 1} 条管哪些空间`" :options="spaces" @change="(v) => setRule(i, { spaces: v as string[] })" />
      <UiSelect :model-value="r.from" multiple size="sm" width="100%" placeholder="所有来源" :aria-label="`第 ${i + 1} 条管哪些来源`" :options="FROM" @change="(v) => setRule(i, { from: v as string[] })" />
      <UiSelect :model-value="r.kinds" multiple size="sm" width="100%" placeholder="所有种类" :aria-label="`第 ${i + 1} 条管哪些种类`" :options="KINDS" @change="(v) => setRule(i, { kinds: v as string[] })" />
      <UiSelect :model-value="r.do" size="sm" width="100%" :aria-label="`第 ${i + 1} 条怎么处理`" :options="DO as never" @change="(v) => setRule(i, { do: v as SecretRule['do'] })" />
      <button type="button" class="btn ghost sm icon" title="删掉这条" :aria-label="`删掉第 ${i + 1} 条`" @click="save({ rules: rules.filter((_, at) => at !== i) }, '删掉了')"><Icon name="x" :size="14" /></button>
      <UiCheckbox v-if="r.do === 'mask'" class="wide small" size="sm" :model-value="r.before" @change="(v) => setRule(i, { before: v })">存下来之前就打码（自己那份也不留原文）</UiCheckbox>
    </div>
    <div class="set-pad"><div class="row wrap">
      <span class="small muted">{{ rules.length ? "从上往下看，先对上的算；都没对上的只贴标签。空间按内容要放进哪个算。" : "现在都只贴标签。" }}</span>
      <button type="button" class="btn sm" @click="addRule"><Icon name="plus" :size="14" />加一条</button>
    </div></div>
    <SetRow label="这些网址旁边的不管" hint="同一段里出现了这个域名，就当是测试环境的，标签也不贴" block>
      <WordTags :model-value="except.domains" label="不管的域名" placeholder="如 test.example.com" :max="200" :max-length="200" @update:model-value="(v) => setExcept({ domains: v })" />
    </SetRow>
    <SetRow label="写着这些字的段落不管" hint="一段是空行隔开的几行；聊天里是一条消息" block>
      <WordTags :model-value="except.words" label="不管的段落里写着" placeholder="如 测试账号" :max="100" :max-length="200" @update:model-value="(v) => setExcept({ words: v })" />
    </SetRow>
    <SetRow label="这些文档和会话不管" hint="贴文档的链接，或会话的 chat_id" block>
      <WordTags :model-value="except.sources" label="不管的文档和会话" placeholder="贴链接，回车加上" :max="500" :max-length="1000" @update:model-value="(v) => setExcept({ sources: v })" />
    </SetRow>
  </SetCard>

  <SetCard id="set-materials-redo" title="已采集的内容重新处理">
    <template #help>改了上面的设置、换了插件，只对新采集的内容起作用。要让以前采集的也照新的来，选一个空间，在后台一份一份地做。</template>
    <SetRow label="哪个空间">
      <span class="row">
        <UiSelect v-model="space" size="sm" width="180px" aria-label="重新处理哪个空间" :options="spaces" />
        <button type="button" class="btn sm" :disabled="starting || (!!redo && !redo.finishedAt)" @click="start">重新处理</button>
      </span>
    </SetRow>
    <div v-if="redo" class="set-pad small redo" role="status">
      <span v-if="redo.finishedAt">「{{ redo.spaceName }}」{{ relTime(redo.finishedAt) }}做完了：看了 {{ redo.done }} 份，改了 {{ redo.changed }} 份<template v-if="redo.removed">，删掉 {{ redo.removed }} 份</template><template v-if="redo.failed">，{{ redo.failed }} 份没做成</template>。</span>
      <span v-else>「{{ redo.spaceName }}」正在做：{{ redo.done }} / {{ redo.total }}<template v-if="redo.waits">，插件“{{ redo.waits }}”没有响应，等它恢复</template></span>
      <details v-if="redo.lost.length"><summary class="warn-text">{{ redo.lost.length }} 份恢复不了原文：平台上已经读不到了</summary><ul><li v-for="l in redo.lost" :key="l.id"><RouterLink :to="`/sources/${l.id}`">{{ l.title }}</RouterLink></li></ul></details>
    </div>
  </SetCard>
</template>

<style scoped>
.on { margin: 0 0 8px; padding-left: 18px; }
.on .badge { margin-left: 6px; }
.rule { grid-template-columns: repeat(3, minmax(0, 1fr)) 150px 30px; align-items: center; gap: 6px 10px; }
.wide { grid-column: 1 / -1; }
.redo { display: grid; gap: 6px; }
.redo ul { margin: 4px 0 0; padding-left: 18px; }
@media (max-width: 720px) {
  .rule { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) 30px; }
  .rule > :nth-child(3) { grid-column: 1; }
  .rule .icon { grid-area: 1 / 3; }
}
</style>
