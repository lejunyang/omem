<script setup lang="ts">
import { computed, ref, watch } from "vue";
import type { MockInterface } from "../../../shared/mock/mock-set";
import { fromLabel, groupInterfaces, interfaceTitle, nextId, VARIANT_KIND_LABEL, variantKind, variantTag } from "../../../shared/mock/panel/mock-view";
import { confirmDialog } from "../../../shared/ui/dialog";
import UiButton from "../../../shared/ui/controls/UiButton.vue";
import UiEmpty from "../../../shared/ui/feedback/UiEmpty.vue";
import UiInput from "../../../shared/ui/controls/UiInput.vue";
import { type MockEditor, pathMatches, type RealResponse } from "../../use-mock-editor";
import MockMatchEditor from "./MockMatchEditor.vue";
import MockVariantEditor from "./MockVariantEditor.vue";

// 「接口」页签的三列（稿子 panel-mock）：接口列表（按路径分组、搜索、变体数，绿点是这一页刚命中过）→
// 这个接口的变体（“怎么认”在顶上，蓝点是这个标签页现在用的那个）→ 变体编辑。
// 接口多时按组折叠；“从这一页的请求里加”列出网络页和采样里还没登记的请求，点一条建接口和一个“真实”变体。

const props = defineProps<{ editor: MockEditor; realResponses: () => Promise<RealResponse[]> }>();
const { editor } = props;

const search = ref("");
const folded = ref(new Set<string>());
const matchOpen = ref(false);
const content = computed(() => editor.draft.value!.content);
const setId = computed(() => editor.selectedId.value);

const filtered = computed(() => {
  const words = search.value.trim().toLowerCase();
  return words ? content.value.interfaces.filter((api) => `${api.match.method} ${api.match.path} ${api.label} ${api.match.operationName ?? ""}`.toLowerCase().includes(words)) : content.value.interfaces;
});
const groups = computed(() => groupInterfaces(filtered.value));
const hitIds = computed(() => new Set(editor.mock.hits.value.filter((hit) => hit.setId === setId.value).map((hit) => hit.interfaceId)));
/** 这个标签页现在每个接口用的变体（编译结果）：变体列表上的蓝点 */
const activeVariant = computed(() => new Map((editor.mock.view.value?.compiled ?? []).filter((entry) => entry.setId === setId.value).map((entry) => [entry.interfaceId, entry.variant.id])));

const api = computed(() => content.value.interfaces.find((item) => item.id === editor.selectedInterface.value) ?? null);
const variant = computed(() => api.value?.variants.find((item) => item.id === editor.selectedVariant.value) ?? null);
// 选中的接口没了（删了、换了集）：选第一个；变体同理
watch(
  () => [content.value.interfaces.length, editor.selectedId.value] as const,
  () => {
    if (!api.value) editor.selectedInterface.value = content.value.interfaces[0]?.id ?? null;
  },
  { immediate: true }
);
watch(
  () => [api.value?.id, api.value?.variants.length] as const,
  () => {
    if (api.value && !variant.value) editor.selectedVariant.value = api.value.variants[0]?.id ?? null;
  },
  { immediate: true }
);

function choose(item: MockInterface): void {
  editor.selectedInterface.value = item.id;
  editor.selectedVariant.value = item.variants[0]?.id ?? null;
  matchOpen.value = false;
}
function toggleGroup(group: string): void {
  const next = new Set(folded.value);
  if (next.has(group)) next.delete(group);
  else next.add(group);
  folded.value = next;
}

function addVariant(): void {
  const target = api.value;
  if (!target) return;
  editor.edit(() => {
    const id = nextId(target.variants, "v");
    target.variants.push({ id, label: `变体 ${target.variants.length + 1}`, from: { kind: "manual" }, status: 200, body: {} });
    editor.selectedVariant.value = id;
  });
}
function addEmpty(): void {
  editor.edit((draft) => {
    const id = nextId(draft.content.interfaces, "api");
    draft.content.interfaces.push({ id, label: "新接口", from: { kind: "manual" }, match: { method: "GET", path: "/api/" }, variants: [{ id: "v-1", label: "变体 1", from: { kind: "manual" }, status: 200, body: {} }] });
    editor.selectedInterface.value = id;
    editor.selectedVariant.value = "v-1";
  });
  matchOpen.value = true;
}
async function removeInterface(): Promise<void> {
  const target = api.value;
  if (!target) return;
  const ok = await confirmDialog(`删掉接口「${target.label}」和它的 ${target.variants.length} 个变体？`, { message: "维度、开关、流程里指到它的项也会失效。保存前都能放弃。", okText: "删掉", danger: true });
  if (!ok) return;
  editor.edit((draft) => {
    draft.content.interfaces.splice(draft.content.interfaces.indexOf(target), 1);
    for (const dimension of draft.content.dimensions) for (const value of dimension.values) delete value.variants[target.id];
    for (const item of draft.content.switches) delete item.variants[target.id];
  });
}

// 从这一页的请求里加：列出还没有接口认得的请求（同一个方法 + 路径只列最近的一条）
const picking = ref(false);
const candidates = ref<RealResponse[]>([]);
async function openPicker(): Promise<void> {
  picking.value = !picking.value;
  if (!picking.value) return;
  const list = await props.realResponses();
  const seen = new Set<string>();
  candidates.value = list
    .sort((a, b) => b.at - a.at)
    .filter((item) => {
      let path = "";
      try {
        path = new URL(item.url).pathname;
      } catch {
        return false;
      }
      const key = item.method + " " + path;
      if (seen.has(key)) return false;
      seen.add(key);
      return !content.value.interfaces.some((existing) => existing.match.method === item.method.toUpperCase() && pathMatches(existing.match.path, path));
    })
    .slice(0, 40);
}
async function add(item: RealResponse): Promise<void> {
  await editor.addFromRequest(item);
  picking.value = false;
}
function pathOf(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
}
</script>

<template>
  <div class="mke-cols" data-testid="mock-interfaces">
    <section class="mke-col mke-list" aria-label="接口">
      <UiInput v-model="search" icon="search" size="sm" placeholder="找接口" aria-label="找接口" data-testid="mock-interface-search" />
      <div class="mke-scroll">
        <template v-for="group in groups" :key="group.group">
          <button type="button" class="mke-group" :aria-expanded="!folded.has(group.group)" @click="toggleGroup(group.group)">
            <span class="ui-ellipsis">{{ group.group }}</span><small>{{ group.items.length }}</small>
          </button>
          <template v-if="!folded.has(group.group)">
            <button
              v-for="item in group.items"
              :key="item.id"
              type="button"
              class="mke-api"
              :class="{ 'is-on': item.id === editor.selectedInterface.value }"
              :data-testid="`mock-interface-${item.id}`"
              :title="item.label"
              @click="choose(item)"
            >
              <span class="ui-method" :class="{ 'is-write': item.match.method !== 'GET', 'is-delete': item.match.method === 'DELETE' }">{{ item.match.method }}</span>
              <span class="ui-ellipsis mk-mono">{{ interfaceTitle(item) }}</span>
              <small>{{ item.variants.length }}</small>
              <i class="mke-dot" :class="{ 'is-on': hitIds.has(item.id) }" :title="hitIds.has(item.id) ? '这一页刚调过' : '这一页还没调过'" />
            </button>
          </template>
        </template>
        <p v-if="!filtered.length" class="mke-hint">{{ content.interfaces.length ? "没有对得上的接口" : "这个集还没有接口" }}</p>
        <ul v-if="picking" class="mke-picker" aria-label="这一页的请求" data-testid="mock-request-picker">
          <li v-if="!candidates.length" class="mke-hint">网络页和采样里没有还没登记的请求。刷新页面、在页面上点一点再来。</li>
          <li v-for="item in candidates" :key="item.method + item.url">
            <button type="button" @click="add(item)">
              <span class="ui-method">{{ item.method }}</span><span class="ui-ellipsis mk-mono" :title="item.url">{{ pathOf(item.url) }}</span><small>{{ item.status || "" }}</small>
            </button>
          </li>
        </ul>
      </div>
      <UiButton size="sm" icon="plus" block data-testid="mock-add-from-request" @click="openPicker">从这一页的请求里加</UiButton>
      <button type="button" class="ui-link mke-small" data-testid="mock-add-interface" @click="addEmpty">或者加一个空接口</button>
    </section>

    <section class="mke-col mke-variants" aria-label="变体">
      <template v-if="api">
        <div class="mke-col-head">
          <strong class="ui-ellipsis mk-mono" :title="`${api.match.method} ${interfaceTitle(api)}`">{{ api.match.method }} {{ interfaceTitle(api) }}</strong>
          <UiButton size="xs" variant="ghost" icon="gear" label="怎么认这个接口" :aria-expanded="matchOpen" data-testid="mock-match-toggle" @click="matchOpen = !matchOpen" />
          <UiButton size="xs" variant="ghost" icon="trash" label="删掉这个接口" @click="removeInterface" />
        </div>
        <MockMatchEditor :editor="editor" :api="api" :open="matchOpen" @close="matchOpen = false" />
        <div class="mke-scroll">
          <button
            v-for="item in api.variants"
            :key="item.id"
            type="button"
            class="mke-var"
            :class="{ 'is-on': item.id === editor.selectedVariant.value }"
            :data-testid="`mock-variant-${item.id}`"
            @click="editor.selectedVariant.value = item.id"
          >
            <i class="mke-dot" :class="{ 'is-accent': activeVariant.get(api.id) === item.id }" :title="activeVariant.get(api.id) === item.id ? '这个标签页现在用它' : ''" />
            <span class="mke-var-main">
              <b class="ui-ellipsis">{{ item.label }}</b>
              <small class="ui-ellipsis">{{ VARIANT_KIND_LABEL[variantKind(item)] }}{{ item.from && item.from.kind !== "manual" ? " · " + fromLabel(item.from) : "" }}</small>
            </span>
            <small class="mke-var-tag">{{ variantTag(item) }}</small>
          </button>
        </div>
        <UiButton size="sm" icon="plus" block data-testid="mock-add-variant" @click="addVariant">新变体</UiButton>
      </template>
      <UiEmpty v-else icon="mock" title="先选一个接口">左边选一个接口，或者从这一页的请求里加。</UiEmpty>
    </section>

    <section class="mke-col mke-edit" aria-label="变体编辑">
      <MockVariantEditor v-if="api && variant" :key="api.id + '/' + variant.id" :editor="editor" :api="api" :variant="variant" @removed="editor.selectedVariant.value = null" />
      <UiEmpty v-else-if="api" icon="plus" title="这个接口还没有变体">点“新变体”加一个。</UiEmpty>
    </section>
  </div>
</template>
