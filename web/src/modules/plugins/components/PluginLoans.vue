<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import { get, post, put } from "../../../api";
import { toast } from "../../../store";
import { confirmDialog } from "../../../lib/dialog";
import SideSheet from "../../../ui/SideSheet.vue";
import UiSelect from "../../../ui/UiSelect.vue";
import Skeleton from "../../../ui/Skeleton.vue";

type Option = { value: string; label: string };
type Rule = { subject: string; space?: string; target: string; match: string; values: string[]; group?: string; action: string };
type Policy = { fallback: string; groups: { name: string; values: string[] }[]; rules: Rule[] };
type Catalog = { targets: Option[]; subjects: Option[]; spaces: Option[]; policy: Policy };
type Result = { action: string; reason: string; rules: number[] };
const props = defineProps<{ plugin: string; title: string }>();
const emit = defineEmits<{ close: []; saved: [] }>();
const url = "/api/plugins/" + props.plugin + "/loans";
const catalog = ref<Catalog>();
const draft = ref<Policy>();
const error = ref("");
const busy = ref(false);
const matches = [{ value: "keyword", label: "包含关键词" }, { value: "resource", label: "资源匹配" }, { value: "all", label: "不限" }];
const actions = [{ value: "approve", label: "每次审批" }, { value: "deny", label: "拒绝借用" }, { value: "allow", label: "按原有条件借用" }];
const fallback = actions.slice(1);
const list = (s: string) => [...new Set(s.split("\n").map(v => v.trim()).filter(Boolean))];
const groups = computed(() => [{ value: "", label: "不使用分组" }, ...draft.value?.groups.filter(g => g.name).map(g => ({ value: g.name, label: g.name })) ?? []]);
const concrete = computed(() => catalog.value?.subjects.filter(s => /^(guests$|guest:|user:)/.test(s.value)) ?? []);
const calls = computed(() => catalog.value?.targets.filter(s => /^(command|tool):/.test(s.value)) ?? []);
const caps = computed(() => catalog.value?.targets.filter(s => s.value.startsWith("cap:")) ?? []);
const sample = ref({ subject: "guests", space: "", target: "", cap: "", resource: "", text: "" });
const result = ref<Result>();
const dirty = computed(() => JSON.stringify(draft.value) !== JSON.stringify(catalog.value?.policy));
watch([sample, draft], () => { result.value = undefined; }, { deep: true });
onMounted(async () => {
  try {
    const data = await get<Catalog>(url);
    catalog.value = data;
    draft.value = structuredClone(data.policy);
    sample.value.target = calls.value[0]?.value ?? "";
    sample.value.cap = caps.value[0]?.value ?? "";
  } catch (e) { error.value = (e as Error).message; }
});
function add() {
  draft.value?.rules.push({ subject: "guests", target: "*", match: "keyword", values: [], action: "approve" });
}
function changeSubject(r: Rule, subject: string) {
  r.subject = subject;
  r.space = subject.startsWith("spaceRole:") ? catalog.value?.spaces[0]?.value : undefined;
}
function changeMatch(r: Rule, match: string) {
  r.match = match;
  if (match === "all") { r.values = []; delete r.group; }
}
function rename(index: number, name: string) {
  const g = draft.value!.groups[index];
  if (g.name) for (const r of draft.value!.rules) if (r.group === g.name) r.group = name.trim() || undefined;
  g.name = name.trim();
}
async function submit(preview: boolean) {
  if (!draft.value || busy.value) return;
  busy.value = true;
  error.value = "";
  try {
    if (preview) {
      const { subject, target, space, text, cap, resource } = sample.value;
      const resources = list(resource);
      result.value = await post<Result>(url + "/preview", {
        policy: draft.value, target, text, space: space || undefined,
        ...(subject.startsWith("user:") ? { user: subject.slice(5) } : { guest: subject === "guests" ? "*" : subject.slice(6) }),
        ...(cap || resources.length ? { requires: [{ capability: cap.slice(4), resources: resources.length ? resources : undefined }] } : {}),
      });
    } else {
      await put(url, draft.value);
      toast("借用权限已保存", "ok");
      emit("saved");
      emit("close");
    }
  } catch (e) { error.value = (e as Error).message; }
  finally { busy.value = false; }
}
async function close() {
  if (!busy.value && (!dirty.value || await confirmDialog("放弃还没保存的借用规则？", { okText: "放弃修改", danger: true }))) emit("close");
}
</script>

<template>
  <SideSheet label="借用权限" :width="640" @close="close">
    <template #head><strong class="clamp2">{{ title }} · 借用权限</strong></template>
    <Skeleton v-if="!catalog && !error" variant="text" :rows="5" />
    <template v-if="catalog && draft">
      <p class="small muted">只在借用别人的登录查询时检查。成员用自己的登录照常查。访客按访客身份判断，仍须符合档案和原有出借条件。</p>
      <div class="row">
        <strong class="fallback-label">未命中时</strong><span class="spacer" />
        <UiSelect v-model="draft.fallback" width="180px" aria-label="未命中规则时" :options="fallback" />
      </div>
      <div class="row"><strong>借用规则</strong><span class="spacer" /><button class="btn sm" @click="add">添加规则</button></div>
      <div v-for="(r, i) in draft.rules" :key="i" class="stack rule">
        <div class="row"><strong>规则 {{ i + 1 }}</strong><span class="spacer" /><button class="btn ghost sm" @click="draft.rules.splice(i, 1)">移除</button></div>
        <div class="pair">
          <label class="field">谁借用<UiSelect :model-value="r.subject" width="100%" aria-label="谁借用" :options="catalog.subjects" @change="v => changeSubject(r, v)" /></label>
          <label v-if="r.subject.startsWith('spaceRole:')" class="field">所在空间<UiSelect :model-value="r.space ?? ''" @change="v => r.space = v" width="100%" aria-label="所在空间" :options="catalog.spaces" /></label>
          <label class="field">权限点或入口<UiSelect v-model="r.target" width="100%" aria-label="权限点或入口" :options="catalog.targets" /></label>
          <label class="field">匹配条件<UiSelect :model-value="r.match" width="100%" aria-label="匹配条件" :options="matches" @change="v => changeMatch(r, v)" /></label>
          <label class="field">命中时<UiSelect v-model="r.action" width="100%" aria-label="命中时" :options="actions" /></label>
        </div>
        <template v-if="r.match !== 'all'">
          <UiSelect v-if="draft.groups.length" :model-value="r.group ?? ''" aria-label="选择分组" :options="groups" @change="v => r.group = v || undefined" />
          <textarea class="input" :value="r.values.join('\n')" :aria-label="r.match === 'keyword' ? '关键词' : '资源'" rows="2" :placeholder="r.match === 'keyword' ? '每行一个关键词，例如 sales.orders' : '每行一个资源，例如 prod.sales.*'" @change="r.values = list(($event.target as HTMLTextAreaElement).value)" />
          <p class="muted small">{{ r.match === 'keyword' ? '包含任意一项即命中，忽略大小写。只检查文本，注释也会命中，改写表名可能漏掉。' : '匹配插件提供的资源名。末尾可写 .* 匹配下级，每个资源都要获准。' }}</p>
        </template>
      </div>
      <p class="muted small">同时命中多条时，先看拒绝，再看每次审批，最后看按原有条件借用。</p>
      <details>
        <summary>关键词和资源分组（{{ draft.groups.length }}）</summary>
        <div class="stack inner">
          <div v-for="(g, i) in draft.groups" :key="i" class="stack rule">
            <div class="row"><input class="input grow" :value="g.name" placeholder="分组名称" aria-label="分组名称" @change="rename(i, ($event.target as HTMLInputElement).value)" />
              <button class="btn ghost sm" :disabled="!!g.name && draft.rules.some(r => r.group === g.name)" @click="draft.groups.splice(i, 1)">移除</button></div>
            <textarea class="input" :value="g.values.join('\n')" rows="3" placeholder="每行一项" aria-label="分组内容" @change="g.values = list(($event.target as HTMLTextAreaElement).value)" />
          </div>
          <button class="btn sm" @click="draft.groups.push({ name: '', values: [] })">添加分组</button>
        </div>
      </details>
      <details v-if="calls.length">
        <summary>试算借用权限</summary>
        <div class="stack inner">
          <p class="small muted">只检查当前草稿，不执行命令，不连接平台。请用虚构的示例。</p>
          <div class="pair">
            <label class="field">借用人<UiSelect v-model="sample.subject" aria-label="借用人" width="100%" :options="concrete" /></label>
            <label class="field">命令或工具<UiSelect v-model="sample.target" aria-label="命令或工具" width="100%" :options="calls" /></label>
            <label v-if="caps.length" class="field">权限点<UiSelect v-model="sample.cap" aria-label="权限点" width="100%" :options="caps" /></label>
            <label v-if="sample.subject.startsWith('user:')" class="field">空间<UiSelect v-model="sample.space" aria-label="空间" width="100%" :options="[{ value: '', label: '不指定空间' }, ...catalog.spaces]" /></label>
          </div>
          <textarea v-model="sample.text" class="input" rows="2" aria-label="示例参数" placeholder="示例参数，例如 select * from sales.orders" />
          <textarea v-if="draft.rules.some(r => r.match === 'resource')" v-model="sample.resource" class="input" rows="2" aria-label="示例资源" placeholder="模拟插件提供的资源名，每行一个" />
          <div class="row"><button class="btn sm" :disabled="busy" @click="submit(true)">试算</button>
            <strong v-if="result">{{ result.reason }}{{ result.rules.length ? '（规则 ' + result.rules.join('、') + '）' : '' }}</strong></div>
        </div>
      </details>
    </template>
    <template #foot>
      <p v-if="error" class="err small" role="alert">{{ error }}</p>
      <span class="spacer" /><button class="btn ghost" :disabled="busy" @click="close">取消</button>
      <button class="btn primary" :disabled="!draft || busy || !dirty" @click="submit(false)">保存借用权限</button>
    </template>
  </SideSheet>
</template>

<style scoped>
p { margin: 0; }
.fallback-label { white-space: nowrap; }
.rule { padding: 12px; border: 1px solid var(--line); border-radius: 10px; gap: 10px; min-width: 0; }
.pair { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px 12px; }
details { min-width: 0; border-top: 1px solid var(--line); padding-top: 12px; }
summary { cursor: pointer; font-weight: 600; }
.inner { padding-top: 12px; }
textarea { resize: vertical; width: 100%; }
.err { width: 100%; max-height: 80px; overflow: auto; }
@media (max-width: 480px) { .pair { grid-template-columns: minmax(0, 1fr); } }
</style>
