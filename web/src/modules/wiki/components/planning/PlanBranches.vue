<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { ApiError, get } from "../../../../api";
import { plainLine } from "../../../../lib/plain";
import Skeleton from "../../../../ui/Skeleton.vue";
import UiCheckbox from "../../../../ui/UiCheckbox.vue";
import VirtualList from "../../../../ui/VirtualList.vue";
import { maxBranches, type BranchChoice, type Branches, type Coverage } from "../../lib/planning";

const props = defineProps<{ space: string; disabled: boolean; refresh: number }>();
const selection = defineModel<BranchChoice[]>({ required: true });
const trail = ref<BranchChoice[]>([]);
const under = computed(() => trail.value.at(-1)?.under);
const cursors = ref([""]);
const data = ref<Branches>();
const error = ref(""), loading = ref(false), stale = ref(false);
const open = ref(false);
const has = (id: string) => selection.value.some(b => b.under === id);
const counts = (r: Coverage) => `共 ${r.total} 份，已打开 ${r.opened}，未读 ${r.unread}，有变化 ${r.changed}，已引用 ${r.cited}`;
let seq = 0;
async function load(background = false) {
  const mine = ++seq, space = props.space;
  const params = new URLSearchParams();
  if (under.value) params.set("under", under.value);
  const after = cursors.value.at(-1);
  if (after) params.set("after", after);
  loading.value = true;
  error.value = "";
  stale.value = false;
  if (!background) data.value = undefined;
  try {
    const result = await get<Branches>(`/api/wiki/${encodeURIComponent(space)}/planning/branches${params.size ? "?" + params : ""}`);
    if (seq !== mine) return;
    if (result.sourceSpace !== space || !Array.isArray(result.branches)) throw new Error("无法读取本空间的材料分支。");
    data.value = result;
  } catch (e) {
    if (seq === mine) {
      stale.value = e instanceof ApiError && [404, 409].includes(e.status);
      error.value = stale.value ? "材料目录已变化，请从头查看并核对所选分支。" : (e as Error).message;
      data.value = undefined;
    }
  } finally { if (seq === mine) loading.value = false; }
}
function visit(path: BranchChoice[]) {
  trail.value = path;
  cursors.value = [""];
  void load();
}
function toggle({ under, title }: BranchChoice) {
  if (has(under)) selection.value = selection.value.filter(b => b.under !== under);
  else if (selection.value.length < maxBranches) selection.value = [...selection.value, { under, title }];
}
watch(() => props.space, () => visit([]), { immediate: true });
watch(() => props.refresh, () => { if (!loading.value && !error.value) void load(true); });
onBeforeUnmount(() => { ++seq; });
</script>

<template>
  <div class="branches">
    <button type="button" class="link" :aria-expanded="open" @click="open = !open">
      {{ open ? "收起材料分支" : "选择材料分支" }}{{ selection.length ? "（已选 " + selection.length + "）" : "" }}
    </button>
    <div v-if="open && trail.length" class="row wrap small">
      <button class="link" type="button" @click="visit([])">全部材料</button>
      <template v-for="(node,i) in trail" :key="node.under">
        / <button v-if="i + 1 < trail.length" class="link" type="button" @click="visit(trail.slice(0,i + 1))">{{ node.title }}</button>
        <span v-else>{{ node.title }}</span>
      </template>
    </div>
    <p v-if="error" class="small error" role="alert">{{ error }} <button class="btn sm" type="button" @click="stale ? visit([]) : load()">{{ stale ? "从头查看" : "重试" }}</button></p>
    <Skeleton v-else-if="!data" :rows="1" variant="lines" />
    <template v-else>
      <p class="small muted">{{ under && !open ? trail.at(-1)?.title + " · " : "" }}{{ counts(data) }}</p>
      <template v-if="open">
        <p class="small muted">最多选 {{ maxBranches }} 个分支。打开过一段也计为已打开。</p>
        <VirtualList v-if="data.branches.length" class="tree" :items="data.branches" :item-key="b => b.under" :estimate="86">
          <template #default="{ item: b }">
            <div class="branch">
              <UiCheckbox :model-value="has(b.under)" :aria-label="'选择分支 ' + b.title" :disabled="disabled || !has(b.under) && selection.length >= maxBranches" @change="toggle(b)">{{ plainLine(b.title) }}</UiCheckbox>
              <button v-if="b.hasChildren" class="btn sm ghost" type="button" :aria-label="'展开 ' + b.title" @click="visit([...trail, {under:b.under,title:b.title}])">看下一级</button>
              <p class="small muted">{{ counts(b) }}</p>
              <p v-if="b.samples.length" class="small">{{ b.samples.map(s => plainLine(s)).join("、") }}</p>
            </div>
          </template>
        </VirtualList>
        <p v-else class="small muted">这里没有下一级分支。</p>
        <div v-if="cursors.length > 1 || data.after" class="row">
          <button v-if="cursors.length > 1" type="button" class="btn sm" @click="cursors.pop(); load()">上一批</button>
          <button v-if="data.after" type="button" class="btn sm" @click="cursors.push(data.after); load()">下一批</button>
        </div>
      </template>
    </template>
    <div v-if="selection.length" class="row wrap">
      <button v-for="b in selection" :key="b.under" type="button" class="btn sm" :aria-label="'移除分支 ' + b.title" :disabled="disabled" @click="toggle(b)">
        <span class="ellipsis" :title="b.title">{{ b.title }}</span> ×
      </button>
    </div>
  </div>
</template>

<style scoped>
.branches { display: grid; grid-template-columns: minmax(0, 1fr); gap: 6px; }
.link { padding: 0; background: none; border: none; cursor: pointer; color: var(--accent); text-align: left; font: inherit; justify-self: start; overflow-wrap: anywhere; }
.link:hover { text-decoration: underline; }
.tree { max-height: min(34vh, 285px); overflow-y: auto; }
.branch { display: grid; grid-template-columns: minmax(0,1fr) auto; gap: 4px 8px; padding: 9px 0; border-top: 1px solid var(--line); }
.branch p { grid-column: 1 / -1; margin-left: 24px; }
.btn { max-width: 100%; }
p { margin: 0; }
.error { color: var(--danger); }
</style>
