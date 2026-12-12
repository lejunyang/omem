<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import { getStorageItems } from "../../../shared/extension-storage";
import type { MockContent } from "../../../shared/mock/mock-set";
import { flowChain, flowStateLabel, interfaceTitle, nextId } from "../../../shared/mock/panel/mock-view";
import { normalizeUserStateProfiles, USER_STATE_PROFILE_STORAGE_KEY } from "../../../shared/user-state/user-state-profiles";
import { confirmDialog, promptDialog } from "../../../shared/ui/dialog";
import UiBadge from "../../../shared/ui/feedback/UiBadge.vue";
import UiButton from "../../../shared/ui/controls/UiButton.vue";
import UiEmpty from "../../../shared/ui/feedback/UiEmpty.vue";
import UiExtraIcon from "../../../shared/ui/icons/UiExtraIcon.vue";
import UiIcon from "../../../shared/ui/icons/UiIcon.vue";
import UiInput from "../../../shared/ui/controls/UiInput.vue";
import UiSelect from "../../../shared/ui/controls/UiSelect.vue";
import type { MockEditor } from "../../use-mock-editor";
import MockPairs from "./MockPairs.vue";

// 「维度、开关和流程」页签（稿子 panel-mock-scenes）：左边按“维度 / 开关 / 流程”列出来，右边编辑选中的那个。
// 维度是一张表：行是接口、列是取值，格子里选这个取值让接口用哪个变体（“不变”就是不受这根轴影响）；
// 开关是一组“接口 → 变体”；流程是状态和流转（表单式：某个接口返回某个变体以后去哪个状态、记住请求里的哪个值）。
// 维度表最后一行给每个取值选登录态档案（和场景上的同义，切到这个取值时提示用哪一份）；流程的每个状态可以起个名字（label，
// 侧边栏的小段写它），id 不变，流转仍按 id 指。

const props = defineProps<{ editor: MockEditor }>();
const { editor } = props;
type Dimension = MockContent["dimensions"][number];
type Switch = MockContent["switches"][number];
type Flow = MockContent["flows"][number];

const content = computed(() => editor.draft.value!.content);
const selected = computed(() => {
  const [kind, id] = (editor.selectedAxis.value ?? "").split(":");
  if (kind === "dim") return { kind: "dim" as const, item: content.value.dimensions.find((item) => item.id === id) };
  if (kind === "sw") return { kind: "sw" as const, item: content.value.switches.find((item) => item.id === id) };
  if (kind === "flow") return { kind: "flow" as const, item: content.value.flows.find((item) => item.id === id) };
  return { kind: null, item: undefined };
});
watch(
  () => [editor.selectedId.value, selected.value.item] as const,
  () => {
    if (selected.value.item) return;
    const first = content.value.dimensions[0] ? "dim:" + content.value.dimensions[0].id : content.value.switches[0] ? "sw:" + content.value.switches[0].id : content.value.flows[0] ? "flow:" + content.value.flows[0].id : null;
    editor.selectedAxis.value = first;
  },
  { immediate: true }
);

const apiOptions = computed(() => content.value.interfaces.map((api) => ({ value: api.id, label: `${api.match.method} ${interfaceTitle(api)}` })));
function apiTitle(id: string): string {
  const api = content.value.interfaces.find((item) => item.id === id);
  return api ? `${api.match.method} ${interfaceTitle(api)}` : `${id}（接口已删）`;
}
function variantOptions(apiId: string, keep = true) {
  const api = content.value.interfaces.find((item) => item.id === apiId);
  return [...(keep ? [{ value: "", label: "不变" }] : []), ...(api?.variants ?? []).map((variant) => ({ value: variant.id, label: variant.label }))];
}

/** 本机登录态档案的名字（DevTools「登录态」页存的），给维度取值选；取值上写着、本机没有的也列出来，免得看不到现在的值 */
const profiles = ref<string[]>([]);
onMounted(async () => {
  const items = await getStorageItems(chrome.storage.local, USER_STATE_PROFILE_STORAGE_KEY).catch(() => ({}) as Record<string, unknown>);
  profiles.value = normalizeUserStateProfiles(items[USER_STATE_PROFILE_STORAGE_KEY]).map((profile) => profile.name);
});
function loginOptions(current: string | undefined) {
  return [{ value: "", label: "不用" }, ...[...new Set([...profiles.value, ...(current ? [current] : [])])].map((name) => ({ value: name, label: name }))];
}
function setLogin(value: Dimension["values"][number], name: unknown): void {
  editor.edit(() => {
    if (typeof name === "string" && name) value.loginProfile = name;
    else delete value.loginProfile;
  });
}

/** 维度表的行：哪个取值里出现过的接口，加上本人刚“加一个接口”还没选变体的 */
const extraRows = ref<string[]>([]);
watch(() => editor.selectedAxis.value, () => (extraRows.value = []));
const dimRows = computed(() => {
  const dimension = selected.value.kind === "dim" ? (selected.value.item as Dimension | undefined) : undefined;
  if (!dimension) return [];
  return [...new Set([...dimension.values.flatMap((value) => Object.keys(value.variants)), ...extraRows.value])];
});
const switchRows = computed(() => {
  const item = selected.value.kind === "sw" ? (selected.value.item as Switch | undefined) : undefined;
  return item ? [...new Set([...Object.keys(item.variants), ...extraRows.value])] : [];
});
const addRowChoice = ref("");
function addRow(id: unknown): void {
  if (typeof id === "string" && id && !extraRows.value.includes(id)) extraRows.value = [...extraRows.value, id];
  addRowChoice.value = "";
}

function bind(target: Record<string, string>, apiId: string, variantId: unknown): void {
  editor.edit(() => {
    if (typeof variantId === "string" && variantId) target[apiId] = variantId;
    else delete target[apiId];
  });
}
function removeDimRow(dimension: Dimension, apiId: string): void {
  editor.edit(() => {
    for (const value of dimension.values) delete value.variants[apiId];
  });
  extraRows.value = extraRows.value.filter((id) => id !== apiId);
}

async function addValue(dimension: Dimension): Promise<void> {
  const label = await promptDialog("新取值叫什么", { placeholder: "例如：平台运营", okText: "加上" });
  if (!label?.trim()) return;
  editor.edit(() => dimension.values.push({ id: nextId(dimension.values, "v"), label: label.trim(), variants: {}, from: { kind: "manual" } }));
}
async function renameValue(dimension: Dimension, index: number): Promise<void> {
  const value = dimension.values[index];
  const label = await promptDialog(`改取值「${value.label}」的名字`, { value: value.label, okText: "改好了" });
  if (label?.trim()) editor.edit(() => (value.label = label.trim()));
}
async function removeValue(dimension: Dimension, index: number): Promise<void> {
  if (!(await confirmDialog(`删掉取值「${dimension.values[index].label}」？`, { message: "选着它的场景会失效，保存时会提示。", okText: "删掉", danger: true }))) return;
  editor.edit(() => dimension.values.splice(index, 1));
}

async function addAxis(kind: "dim" | "sw" | "flow"): Promise<void> {
  const name = { dim: "维度", sw: "开关", flow: "流程" }[kind];
  const label = await promptDialog(`新${name}叫什么`, { placeholder: kind === "dim" ? "例如：账号类型" : kind === "sw" ? "例如：保存失败" : "例如：退款申请", okText: "加上" });
  if (!label?.trim()) return;
  editor.edit((draft) => {
    if (kind === "dim") {
      const id = nextId(draft.content.dimensions, "dim");
      draft.content.dimensions.push({ id, label: label.trim(), values: [] });
      editor.selectedAxis.value = "dim:" + id;
    } else if (kind === "sw") {
      const id = nextId(draft.content.switches, "sw");
      draft.content.switches.push({ id, label: label.trim(), variants: {} });
      editor.selectedAxis.value = "sw:" + id;
    } else {
      const id = nextId(draft.content.flows, "flow");
      draft.content.flows.push({ id, label: label.trim(), initial: "start", states: [{ id: "start" }] });
      editor.selectedAxis.value = "flow:" + id;
    }
  });
}
async function removeAxis(): Promise<void> {
  const { kind, item } = selected.value;
  if (!kind || !item) return;
  if (!(await confirmDialog(`删掉「${item.label}」？`, { message: "场景里选着它的会失效，保存时会提示。保存前都能放弃。", okText: "删掉", danger: true }))) return;
  editor.edit((draft) => {
    const list = kind === "dim" ? draft.content.dimensions : kind === "sw" ? draft.content.switches : draft.content.flows;
    (list as Array<{ id: string }>).splice(list.findIndex((entry) => entry.id === item.id), 1);
  });
}

// 流程
const flow = computed(() => (selected.value.kind === "flow" ? (selected.value.item as Flow | undefined) : undefined));
async function addState(target: Flow): Promise<void> {
  const id = await promptDialog("新状态的名字（流程里用它指向这一步）", { placeholder: "例如：审核中", okText: "加上" });
  const clean = id?.trim();
  if (!clean || target.states.some((state) => state.id === clean)) return;
  editor.edit(() => target.states.push({ id: clean }));
}
function removeState(target: Flow, index: number): void {
  editor.edit(() => {
    const [state] = target.states.splice(index, 1);
    if (target.initial === state.id) target.initial = target.states[0]?.id ?? "";
  });
}
function addStep(state: Flow["states"][number]): void {
  const api = content.value.interfaces[0];
  if (!api) return;
  editor.edit(() => {
    state.on = [...(state.on ?? []), { interface: api.id, variant: api.variants[0]?.id ?? "" }];
  });
}
/** 流程的某一步让一个接口用某个变体；变体空着就是这一步不管它 */
function setStateVariant(state: Flow["states"][number], apiId: string, variantId: string): void {
  if (!apiId) return;
  editor.edit(() => {
    const next = { ...state.variants };
    if (variantId) next[apiId] = variantId;
    else delete next[apiId];
    if (Object.keys(next).length) state.variants = next;
    else delete state.variants;
  });
}

/** 状态的名字：空着就去掉（界面回到写 id） */
function setStateLabel(state: Flow["states"][number], value: string): void {
  editor.edit(() => {
    if (value.trim()) state.label = value.slice(0, 200);
    else delete state.label;
  });
}

/** 流程记住的值在响应体里的写法 */
const PLACEHOLDER = "{{名字}}";
const stateOptions = (target: Flow) => [{ value: "", label: "停在这一步" }, ...target.states.map((state) => ({ value: state.id, label: state.label || state.id }))];
</script>

<template>
  <div class="mke-cols is-two" data-testid="mock-axes">
    <section class="mke-col mke-list" aria-label="维度、开关和流程">
      <div class="mke-scroll">
        <p class="mke-group is-static"><UiExtraIcon name="filter" size="xs" />维度 · 每根轴选一个</p>
        <button
          v-for="item in content.dimensions"
          :key="item.id"
          type="button"
          class="mke-axis-row"
          :class="{ 'is-on': editor.selectedAxis.value === 'dim:' + item.id }"
          :data-testid="`mock-axis-dim-${item.id}`"
          @click="editor.selectedAxis.value = 'dim:' + item.id"
        >
          <b class="ui-ellipsis">{{ item.label }}</b>
          <small class="ui-ellipsis">{{ item.values.map((value) => value.label).join(" / ") || "还没有取值" }}</small>
        </button>
        <p class="mke-group is-static"><UiIcon name="plug" size="xs" />开关 · 可以叠加</p>
        <button
          v-for="item in content.switches"
          :key="item.id"
          type="button"
          class="mke-axis-row"
          :class="{ 'is-on': editor.selectedAxis.value === 'sw:' + item.id }"
          @click="editor.selectedAxis.value = 'sw:' + item.id"
        >
          <b class="ui-ellipsis">{{ item.label }}</b>
          <small class="ui-ellipsis">{{ Object.keys(item.variants).map(apiTitle).join("、") || "还没指定接口" }}</small>
        </button>
        <p class="mke-group is-static"><UiIcon name="chevr" size="xs" />流程</p>
        <button
          v-for="item in content.flows"
          :key="item.id"
          type="button"
          class="mke-axis-row"
          :class="{ 'is-on': editor.selectedAxis.value === 'flow:' + item.id }"
          @click="editor.selectedAxis.value = 'flow:' + item.id"
        >
          <b class="ui-ellipsis">{{ item.label }}</b>
          <small class="ui-ellipsis">{{ flowChain(item).map((id) => flowStateLabel(item, id)).join(" → ") }}</small>
        </button>
      </div>
      <div class="mke-add3">
        <UiButton size="sm" icon="plus" data-testid="mock-add-dimension" @click="addAxis('dim')">维度</UiButton>
        <UiButton size="sm" icon="plus" data-testid="mock-add-switch" @click="addAxis('sw')">开关</UiButton>
        <UiButton size="sm" icon="plus" @click="addAxis('flow')">流程</UiButton>
      </div>
    </section>

    <section class="mke-col mke-edit" aria-label="编辑">
      <UiEmpty v-if="!selected.item" icon="mock" title="还没有维度、开关和流程">
        维度是一根互斥的轴（账号类型：商家 / 代理商），开关是可以叠加的注入（保存失败、列表超时），流程是有状态的流转（提交以后详情变成“审核中”）。
      </UiEmpty>
      <template v-else>
        <div class="mke-variant-head">
          <UiInput class="mke-variant-name" :model-value="selected.item.label" aria-label="名字" @update:model-value="(value) => editor.edit(() => (selected.item!.label = value))" />
          <UiBadge>{{ { dim: "维度", sw: "开关", flow: "流程" }[selected.kind!] }}</UiBadge>
          <span class="ui-grow" />
          <UiButton size="sm" variant="danger" @click="removeAxis">删除</UiButton>
        </div>

        <!-- 维度：行是接口，列是取值 -->
        <template v-if="selected.kind === 'dim'">
          <p class="mke-hint">每个取值指定几个接口用哪个变体；没写的接口不受这根轴影响。</p>
          <div class="mke-table-wrap">
            <table class="mke-table" data-testid="mock-dimension-table">
              <thead>
                <tr>
                  <th>接口</th>
                  <th v-for="(value, index) in (selected.item as Dimension).values" :key="value.id">
                    <span class="mke-th">
                      <button type="button" class="ui-link" :title="`改「${value.label}」的名字`" @click="renameValue(selected.item as Dimension, index)">{{ value.label }}</button>
                      <UiButton size="xs" variant="ghost" icon="x" :label="`删掉取值 ${value.label}`" @click="removeValue(selected.item as Dimension, index)" />
                    </span>
                  </th>
                  <th aria-label="删掉这一行" />
                </tr>
              </thead>
              <tbody>
                <tr v-for="apiId in dimRows" :key="apiId">
                  <td class="mk-mono ui-ellipsis" :title="apiTitle(apiId)">{{ apiTitle(apiId) }}</td>
                  <td v-for="value in (selected.item as Dimension).values" :key="value.id">
                    <UiSelect variant="inline" size="sm" :model-value="value.variants[apiId] ?? ''" :options="variantOptions(apiId)" :aria-label="`${value.label} 时 ${apiTitle(apiId)} 用哪个变体`" @change="(id) => bind(value.variants, apiId, id)" />
                  </td>
                  <td><UiButton size="xs" variant="ghost" icon="x" :label="`这根轴不管 ${apiTitle(apiId)}`" @click="removeDimRow(selected.item as Dimension, apiId)" /></td>
                </tr>
                <tr v-if="(selected.item as Dimension).values.length" class="mke-login-row" data-testid="mock-dimension-login">
                  <td class="mke-login-head" title="切到这个取值时提示用哪一份登录态（档案在「登录态」页）">登录态档案</td>
                  <td v-for="value in (selected.item as Dimension).values" :key="value.id">
                    <UiSelect
                      variant="inline"
                      size="sm"
                      :model-value="value.loginProfile ?? ''"
                      :options="loginOptions(value.loginProfile)"
                      :aria-label="`${value.label} 时用哪份登录态`"
                      :data-testid="`mock-dimension-login-${value.id}`"
                      @change="(name) => setLogin(value, name)"
                    />
                  </td>
                  <td />
                </tr>
              </tbody>
            </table>
          </div>
          <div class="mke-acts">
            <UiSelect v-model="addRowChoice" class="mke-auto" size="sm" icon="plus" placeholder="加一个接口" :options="apiOptions.filter((item) => !dimRows.includes(item.value))" aria-label="加一个接口" data-testid="mock-dimension-add-row" @change="addRow" />
            <UiButton size="sm" icon="plus" data-testid="mock-dimension-add-value" @click="addValue(selected.item as Dimension)">加一个取值</UiButton>
          </div>
        </template>

        <!-- 开关：一组接口 → 变体 -->
        <template v-else-if="selected.kind === 'sw'">
          <p class="mke-hint">打开这个开关时，下面这些接口改用指定的变体；可以和别的开关、维度叠在一起（开关优先于维度）。</p>
          <ul class="mke-binds" data-testid="mock-switch-binds">
            <li v-for="apiId in switchRows" :key="apiId">
              <span class="mk-mono ui-ellipsis" :title="apiTitle(apiId)">{{ apiTitle(apiId) }}</span>
              <UiSelect size="sm" :model-value="(selected.item as Switch).variants[apiId] ?? ''" :options="variantOptions(apiId)" :aria-label="`${apiTitle(apiId)} 用哪个变体`" @change="(id) => bind((selected.item as Switch).variants, apiId, id)" />
              <UiButton size="xs" variant="ghost" icon="x" :label="`不管 ${apiTitle(apiId)}`" @click="bind((selected.item as Switch).variants, apiId, '')" />
            </li>
          </ul>
          <UiSelect v-model="addRowChoice" class="mke-auto" size="sm" icon="plus" placeholder="加一个接口" :options="apiOptions.filter((item) => !switchRows.includes(item.value))" aria-label="加一个接口" @change="addRow" />
        </template>

        <!-- 流程：状态和流转 -->
        <template v-else-if="flow">
          <p class="mke-hint">从开头的状态起，某个接口返回了某个变体以后去下一个状态；每个状态可以让几个接口换变体，也可以记住请求里的值（响应里写 {{ PLACEHOLDER }} 取用）。</p>
          <label class="ui-field mke-auto">
            <span class="ui-field-label">从哪个状态开始</span>
            <UiSelect size="sm" :model-value="flow.initial" :options="flow.states.map((state) => ({ value: state.id, label: state.label || state.id }))" aria-label="开始的状态" @change="(id) => editor.edit(() => (flow!.initial = String(id)))" />
          </label>
          <article v-for="(state, index) in flow.states" :key="state.id" class="mke-state">
            <div class="mke-sub">
              <h4 class="mke-state-id" :title="`流转里用 ${state.id} 指这一步`">{{ state.id }}<small v-if="state.id === flow.initial"> · 开头</small></h4>
              <UiInput
                class="mke-state-name"
                size="sm"
                :model-value="state.label ?? ''"
                placeholder="名字（侧边栏上显示）"
                :aria-label="`状态 ${state.id} 的名字`"
                :data-testid="`mock-flow-label-${state.id}`"
                @update:model-value="(value) => setStateLabel(state, value)"
              />
              <span class="ui-grow" />
              <UiButton size="xs" variant="ghost" icon="trash" :label="`删掉状态 ${state.id}`" :disabled="flow.states.length < 2" @click="removeState(flow, index)" />
            </div>
            <span class="mke-match-label">这一步让接口用</span>
            <ul class="mke-binds" :data-testid="`mock-flow-binds-${state.id}`">
              <li v-for="(variantId, apiId) in state.variants ?? {}" :key="apiId">
                <span class="mk-mono ui-ellipsis" :title="apiTitle(String(apiId))">{{ apiTitle(String(apiId)) }}</span>
                <UiSelect size="sm" :model-value="variantId" :options="variantOptions(String(apiId), false)" :aria-label="`这一步 ${apiTitle(String(apiId))} 用哪个变体`" @change="(id) => setStateVariant(state, String(apiId), String(id))" />
                <UiButton size="xs" variant="ghost" icon="x" :label="`这一步不管 ${apiTitle(String(apiId))}`" @click="setStateVariant(state, String(apiId), '')" />
              </li>
            </ul>
            <UiSelect
              class="mke-auto"
              size="sm"
              icon="plus"
              placeholder="加一个接口"
              :model-value="''"
              :options="apiOptions.filter((item) => !(item.value in (state.variants ?? {})))"
              aria-label="这一步再让一个接口换变体"
              :data-testid="`mock-flow-add-${state.id}`"
              @change="(id) => setStateVariant(state, String(id), variantOptions(String(id), false)[0]?.value ?? '')"
            />
            <span class="mke-match-label">流转</span>
            <div v-for="(step, at) in state.on ?? []" :key="at" class="mke-step">
              <span>当</span>
              <UiSelect size="sm" :model-value="step.interface" :options="apiOptions" aria-label="哪个接口" @change="(id) => editor.edit(() => { step.interface = String(id); step.variant = variantOptions(String(id), false)[0]?.value ?? ''; })" />
              <span>返回</span>
              <UiSelect size="sm" :model-value="step.variant" :options="variantOptions(step.interface, false)" aria-label="哪个变体" @change="(id) => editor.edit(() => (step.variant = String(id)))" />
              <span>去</span>
              <UiSelect size="sm" :model-value="step.goto ?? ''" :options="stateOptions(flow)" aria-label="去哪个状态" @change="(id) => editor.edit(() => (id ? (step.goto = String(id)) : delete step.goto))" />
              <UiButton size="xs" variant="ghost" icon="x" label="删掉这条流转" @click="editor.edit(() => state.on!.splice(at, 1))" />
              <MockPairs
                class="mke-step-remember"
                :model-value="step.remember"
                key-label="记成什么名字"
                value-label="请求里的 JSONPath"
                key-placeholder="order"
                value-placeholder="$.id"
                add-text="记住一个值"
                @change="(value) => editor.edit(() => (value ? (step.remember = value) : delete step.remember))"
              />
            </div>
            <UiButton size="xs" variant="ghost" icon="plus" :disabled="!content.interfaces.length" @click="addStep(state)">一条流转</UiButton>
          </article>
          <UiButton size="sm" icon="plus" @click="addState(flow)">加一个状态</UiButton>
        </template>
      </template>
    </section>
  </div>
</template>
