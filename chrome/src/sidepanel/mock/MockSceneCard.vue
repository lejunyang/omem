<script setup lang="ts">
import { computed, ref } from "vue";
import type { MockMutation } from "../../shared/mock/mock-messages";
import type { MockChoices } from "../../shared/mock/mock-session";
import type { MockContent, MockVariant } from "../../shared/mock/mock-set";
import { flowChain, flowStateLabel, interfaceTitle, mockLoginProfiles, sceneState, switchOn } from "../../shared/mock/panel/mock-view";
import { useUserStateContext } from "../../shared/user-state/use-user-state-context";
import UiButton from "../../shared/ui/controls/UiButton.vue";
import UiChips from "../../shared/ui/controls/UiChips.vue";
import UiExtraIcon from "../../shared/ui/icons/UiExtraIcon.vue";
import UiIcon from "../../shared/ui/icons/UiIcon.vue";
import UiSelect from "../../shared/ui/controls/UiSelect.vue";

// 侧边栏 Mock 页的场景卡（稿子 side-mock）：场景一行（点开是场景列表，可搜索；带入口的能打开入口）、
// 维度（单选胶囊）、开关（可叠加胶囊）、流程（一排小段，当前段实心，点一段跳过去，「重来」回到开头）、临时覆盖（能一条条清掉）。
// 维度多的集按“维度 / 开关 / 流程”三块折叠。助手交回改动时整张卡收成一行（collapsed）。
// 流程的小段写状态的名字（label），没有名字才写 id。
// 场景或选中的维度取值带登录态档案（loginProfile）时，卡片里一行“要用登录态「X」”：在用的写“在用”，
// 本机有这个档案的给「切过去」（和 popup 的登录态下拉同一个入口，切了以后要刷新页面），没有的说一声。两处一样处理，不自动切。
// 这里只发 mutation，状态由后台改完再推回来（同一份状态 popup 和 DevTools 也在读）。

const props = defineProps<{
  setId: string;
  content: MockContent;
  choice: MockChoices | undefined;
  drafts: Record<string, MockVariant> | undefined;
  collapsed: boolean;
  busy: boolean;
}>();
const emit = defineEmits<{ change: [mutation: MockMutation]; reset: []; expand: []; open: [url: string] }>();

const folded = ref(new Set<string>());
const toggleFold = (id: string) => {
  const next = new Set(folded.value);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  folded.value = next;
};
/** 一类东西超过这么多项才折叠（三四个维度一眼看得完） */
const FOLD_AT = 4;

const scene = computed(() => sceneState(props.content, props.choice));
const sceneOptions = computed(() => [
  ...props.content.scenes.map((item) => ({ value: item.id, label: item.label, hint: item.description })),
  ...(props.choice?.scene ? [] : [{ value: "", label: "不用场景（手动选）" }])
]);
const switchesOn = computed(() => props.content.switches.filter((item) => switchOn(props.choice, item.id)).map((item) => item.id));
const summary = computed(() => {
  const names = [scene.value.scene?.label ?? "", ...props.content.switches.filter((item) => switchesOn.value.includes(item.id) && !scene.value.scene?.switches?.includes(item.id)).map((item) => item.label)];
  return names.filter(Boolean).join(" · ") || "没有选场景";
});

/** 临时覆盖：选了别的变体的接口（overrides）和在标签页里试用的响应草稿（drafts） */
const overrides = computed(() => {
  const rows: Array<{ id: string; title: string; variant: string; draft: boolean }> = [];
  for (const [id, variantId] of Object.entries(props.choice?.overrides ?? {})) {
    const api = props.content.interfaces.find((item) => item.id === id);
    rows.push({ id, title: api ? `${api.match.method} ${interfaceTitle(api)}` : id, variant: api?.variants.find((item) => item.id === variantId)?.label ?? variantId, draft: false });
  }
  for (const [id, variant] of Object.entries(props.drafts ?? {})) {
    const api = props.content.interfaces.find((item) => item.id === id);
    rows.push({ id, title: api ? `${api.match.method} ${interfaceTitle(api)}` : id, variant: `${variant.label}（试用的响应）`, draft: true });
  }
  return rows;
});

const entry = computed(() => scene.value.scene?.entryUrl ?? "");

// 登录态档案：按名字对本机的档案
const userState = useUserStateContext();
const switching = ref("");
const logins = computed(() =>
  mockLoginProfiles(props.content, props.choice).map((item) => {
    const profile = userState.profiles.value.find((entry) => entry.name === item.name);
    return { ...item, id: profile?.id ?? "", active: !!profile?.enabled };
  })
);
async function useLogin(id: string): Promise<void> {
  if (!id || switching.value) return;
  switching.value = id;
  try {
    await userState.applyProfile(id);
  } finally {
    switching.value = "";
  }
}

function setDimension(id: string, value: unknown): void {
  emit("change", { kind: "dimension", setId: props.setId, id, value: typeof value === "string" ? value : null });
}
function setSwitches(value: unknown): void {
  const next = new Set(Array.isArray(value) ? (value as string[]) : []);
  for (const item of props.content.switches) {
    const on = next.has(item.id);
    if (on !== switchesOn.value.includes(item.id)) emit("change", { kind: "switch", setId: props.setId, id: item.id, on });
  }
}
function clearOverride(row: { id: string; draft: boolean }): void {
  emit("change", row.draft ? { kind: "draft", setId: props.setId, id: row.id, variant: null } : { kind: "override", setId: props.setId, id: row.id, value: null });
}
function flowAt(flow: MockContent["flows"][number]): string {
  return props.choice?.flows[flow.id] ?? flow.initial;
}
</script>

<template>
  <button v-if="collapsed" type="button" class="mk-scene-line" data-testid="mock-scene-line" @click="emit('expand')">
    <UiIcon name="mock" size="sm" />
    <span class="ui-ellipsis">{{ summary }}</span>
    <span class="ui-link">展开</span>
  </button>
  <section v-else class="side-card mk-scene" aria-label="场景" data-testid="mock-scene-card">
    <div class="mk-scene-head">
      <h3>场景</h3>
      <span class="ui-grow" />
      <button type="button" class="ui-link" title="维度、开关和临时覆盖都回到默认（每个接口用第一个变体）" data-testid="mock-scene-reset" @click="emit('reset')">回到默认</button>
    </div>
    <div class="mk-scene-pick">
      <UiSelect
        :model-value="choice?.scene ?? ''"
        :options="sceneOptions"
        :disabled="busy || !content.scenes.length"
        :empty-text="'这个集还没有场景'"
        :search-at="6"
        aria-label="场景"
        data-testid="mock-scene-select"
        @change="(id) => id && emit('change', { kind: 'scene', setId, id: String(id) })"
      >
      </UiSelect>
      <span v-if="scene.changed" class="mk-changed" title="手动改过维度或开关，和场景写的不一样了">已改动</span>
    </div>
    <p v-if="entry" class="mk-entry">
      <UiIcon name="link" size="xs" /><span class="ui-ellipsis" :title="entry">入口 {{ entry }}</span>
      <button type="button" class="ui-link" data-testid="mock-scene-entry" @click="emit('open', entry)">打开入口</button>
    </p>

    <template v-if="content.dimensions.length">
      <button v-if="content.dimensions.length > FOLD_AT" type="button" class="mk-fold" :aria-expanded="!folded.has('dims')" @click="toggleFold('dims')">
        维度 {{ content.dimensions.length }} 根 · {{ folded.has("dims") ? "展开" : "收起" }}
      </button>
      <template v-if="!folded.has('dims')">
        <div v-for="dimension in content.dimensions" :key="dimension.id" class="mk-axis" :data-testid="`mock-dimension-${dimension.id}`">
          <span class="mk-axis-label"><UiExtraIcon name="filter" size="xs" />{{ dimension.label }}</span>
          <UiChips
            mode="single"
            allow-empty
            :model-value="choice?.dimensions[dimension.id] ?? null"
            :options="dimension.values.map((value) => ({ value: value.id, label: value.label }))"
            :aria-label="dimension.label"
            @change="(value) => setDimension(dimension.id, value)"
          />
        </div>
      </template>
    </template>

    <div v-if="content.switches.length" class="mk-axis" data-testid="mock-switches">
      <button v-if="content.switches.length > FOLD_AT * 2" type="button" class="mk-fold" :aria-expanded="!folded.has('switches')" @click="toggleFold('switches')">
        开关 {{ switchesOn.length }} / {{ content.switches.length }} 个开着 · {{ folded.has("switches") ? "展开" : "收起" }}
      </button>
      <span v-else class="mk-axis-label"><UiIcon name="plug" size="xs" />开关 · 可以叠加</span>
      <UiChips
        v-if="!folded.has('switches')"
        mode="multi"
        :model-value="switchesOn"
        :options="content.switches.map((item) => ({ value: item.id, label: item.label }))"
        aria-label="开关"
        @change="setSwitches"
      />
    </div>

    <div v-for="flow in content.flows" :key="flow.id" class="mk-axis" :data-testid="`mock-flow-${flow.id}`">
      <span class="mk-axis-label">
        <UiIcon name="chevr" size="xs" />{{ flow.label }}
        <span class="ui-grow" />
        <button type="button" class="ui-link" title="回到流程开头，记住的值保留" @click="emit('change', { kind: 'flow', setId, id: flow.id, value: null })">重来</button>
      </span>
      <div class="mk-flow">
        <template v-for="(state, index) in flowChain(flow)" :key="state">
          <span v-if="index" class="mk-flow-arrow" aria-hidden="true">→</span>
          <button
            type="button"
            class="mk-flow-step"
            :class="{ 'is-on': flowAt(flow) === state, 'is-first': state === flow.initial }"
            :aria-pressed="flowAt(flow) === state"
            :title="`跳到「${flowStateLabel(flow, state)}」`"
            :data-state="state"
            @click="emit('change', { kind: 'flow', setId, id: flow.id, value: state })"
          >{{ flowStateLabel(flow, state) }}</button>
        </template>
      </div>
    </div>

    <ul v-if="logins.length" class="mk-logins" data-testid="mock-login">
      <li v-for="item in logins" :key="item.name">
        <UiIcon name="user" size="xs" />
        <span class="ui-ellipsis" :title="`${item.from}要用登录态「${item.name}」`">要用登录态「{{ item.name }}」<small> · {{ item.from }}</small></span>
        <span v-if="item.active" class="mk-login-on">在用</span>
        <UiButton v-else-if="item.id" size="xs" :busy="switching === item.id" data-testid="mock-login-use" @click="useLogin(item.id)">切过去</UiButton>
        <span v-else class="mk-login-missing" title="在 DevTools 的 omem 面板「登录态」页存一份同名的档案">本机没有</span>
      </li>
      <li v-if="userState.userStateMessage.value && switching === ''" class="mk-login-note" role="status">{{ userState.userStateMessage.value }}已经打开的页面刷新以后才换账号。</li>
    </ul>

    <div v-if="overrides.length" class="mk-overrides" data-testid="mock-overrides">
      <span class="mk-axis-label">临时覆盖 · 只在这个标签页</span>
      <ul>
        <li v-for="row in overrides" :key="row.id + row.draft">
          <span class="ui-ellipsis mk-mono" :title="row.title">{{ row.title }}</span>
          <span class="ui-ellipsis mk-override-variant">{{ row.variant }}</span>
          <UiButton size="xs" variant="ghost" icon="x" :label="`清掉 ${row.title} 的临时覆盖`" @click="clearOverride(row)" />
        </li>
      </ul>
    </div>
  </section>
</template>
