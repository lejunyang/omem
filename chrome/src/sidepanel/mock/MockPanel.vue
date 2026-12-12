<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";
import type { MockMutation } from "../../shared/mock/mock-messages";
import type { MockLocation, MockSet } from "../../shared/mock/mock-sync-types";
import { reasonLabel, shortTime, variantKind } from "../../shared/mock/panel/mock-view";
import UiButton from "../../shared/ui/controls/UiButton.vue";
import UiCheckbox from "../../shared/ui/controls/UiCheckbox.vue";
import UiEmpty from "../../shared/ui/feedback/UiEmpty.vue";
import UiIcon from "../../shared/ui/icons/UiIcon.vue";
import UiNotice from "../../shared/ui/feedback/UiNotice.vue";
import UiSelect from "../../shared/ui/controls/UiSelect.vue";
import UiSkeleton from "../../shared/ui/feedback/UiSkeleton.vue";
import UiTextarea from "../../shared/ui/controls/UiTextarea.vue";
import { needsSiteGrant, useMockTab } from "../../shared/mock/panel/use-mock-tab";
import MockAssist from "./MockAssist.vue";
import MockSampleCard from "./MockSampleCard.vue";
import MockSceneCard from "./MockSceneCard.vue";
import type { PageStatus } from "../pages";
import type { DemoContext } from "../use-demo";
import { useMockAssist } from "./use-mock-assist";
import type { OmemContext } from "../use-omem";
import { useWebTab } from "../use-web-tab";

// 侧边栏的「Mock」页（稿子 side-mock-*，方案 docs/v2/adapters/browser-extension.md 第八节，设计说明 3.3）：
// 顶上是这个标签页的总开关、用哪个集、复制复现链接；下面是场景卡（场景、维度、开关、流程、临时覆盖）、
// 命中记录、“把这一页现在的接口存成一个场景”，底部固定“和助手说”。接口和变体的编辑在 DevTools 的 omem 面板。
// 运行状态都在后台（omem-mock:command），这里读 state、发 mutation；页面看得见时开着采样，切走或换标签页时关掉旧页的。

const props = defineProps<{ omem: OmemContext; demo: DemoContext }>();
const emit = defineEmits<{ status: [status: PageStatus] }>();
const { status: omemStatus, spaces: omemSpaces, space: omemSpace } = props.omem;

const root = ref<HTMLElement>();
const { tab, ready } = useWebTab();
const tabId = computed(() => tab.value?.id ?? null);
let assistEvents: ((event: import("../../shared/mock/mock-events").MockEvent) => void) | null = null;
const mock = useMockTab(tabId, { hits: true, onEvent: (event) => assistEvents?.(event) });
const { view, state, sets, currentSetId, currentSet, active } = mock;
const page = computed(() => (tab.value ? { origin: new URL(tab.value.url).origin } : null));
// online：连上 omem 且集不是离线缓存时；从断开变回连上，对话区再从 omem 读一次
const assist = useMockAssist(mock, page, {
  space: () => (locations.value.length ? undefined : omemSpace.value || undefined),
  online: () => omemStatus.value.state === "ok" && !!view.value && !view.value.offline
});
assistEvents = assist.onEvent;

const content = shallowRef<MockSet | null>(null);
const locations = ref<MockLocation[]>([]);
const actionError = ref("");
const done = ref("");
const grant = ref(false);
const busy = ref(false);
const showSample = ref(false);
const showHits = ref(false);
const sceneOpen = ref(false);
const text = ref("");
const visible = ref(false);

const connected = computed(() => omemStatus.value.state === "ok");
const host = computed(() => (tab.value ? new URL(tab.value.url).hostname : ""));
const trialId = computed(() => state.value?.preview?.id ?? null);
const hasProposals = computed(() => !!assist.current.value?.proposals.length);
const notWeb = computed(() => ready.value && !tab.value);

// 导航角标：这个标签页的 Mock 开着（总开关开、选了集）时一个绿点
watch(active, (on) => emit("status", on ? { dot: "ok" } : {}), { immediate: true });

/** 选中集的完整内容（场景、维度、开关、流程）：版本变了、试用开始或结束时重读 */
watch(
  () => [tabId.value, currentSetId.value, currentSet.value?.revision, trialId.value] as const,
  async ([id, setId]) => {
    if (id === null || !setId) {
      content.value = null;
      return;
    }
    content.value = await mock.command("get", { id: setId }).catch(() => null);
  },
  { immediate: true }
);
/** 这一页是哪个空间、哪个仓库的（omem 的站点设置和集的站点），换页时查一次 */
watch(
  () => [tabId.value, host.value, connected.value] as const,
  async ([id]) => {
    locations.value = id === null || !connected.value ? [] : await mock.command("site", {}).catch(() => []);
  },
  { immediate: true }
);
const repoLine = computed(() => {
  const match = locations.value.find((item) => item.repo) ?? locations.value[0];
  const unknown = "还没认出这是哪个仓库，助手会只照真实请求写";
  if (!match) return unknown;
  const space = omemSpaces.value.find((item) => item.id === match.space)?.name ?? match.space;
  if (!match.repo) return `空间 ${space} · ${unknown}`;
  const repo = omemSpaces.value.find((item) => item.id === match.repo)?.name ?? match.repo;
  return `空间 ${space} · 仓库 ${repo}${locations.value.length > 1 ? ` 等 ${locations.value.length} 处` : ""}`;
});

// 采样：Mock 页看得见时开，切走（或换了标签页）时关掉旧页的。采样要页面钩子的桥，没授权的站点会失败，给授权按钮。
let sampledTab: number | null = null;
async function syncSampling(): Promise<void> {
  const want = visible.value && tabId.value !== null && !mock.error.value ? tabId.value : null;
  if (sampledTab !== null && sampledTab !== want) {
    const old = sampledTab;
    sampledTab = null;
    // 关的是原来那个标签页（可能已经不是当前的了），所以直接按 tabId 发
    await chrome.runtime.sendMessage({ type: "omem-mock:command", tabId: old, op: "sampling", enabled: false }).catch(() => undefined);
  }
  if (want !== null && sampledTab !== want) {
    sampledTab = want;
    try {
      await mock.command("sampling", { enabled: true });
      grant.value = false;
    } catch (failure) {
      if (needsSiteGrant((failure as Error).message)) grant.value = true;
    }
  }
}
watch([visible, tabId, () => mock.error.value], () => void syncSampling());
let observer: IntersectionObserver | null = null;
onMounted(() => {
  if (!root.value) return;
  observer = new IntersectionObserver((records) => (visible.value = records.some((record) => record.isIntersecting)));
  observer.observe(root.value);
});
onBeforeUnmount(() => {
  observer?.disconnect();
  if (sampledTab !== null) void chrome.runtime.sendMessage({ type: "omem-mock:command", tabId: sampledTab, op: "sampling", enabled: false }).catch(() => undefined);
});

/** 改运行状态；没授权的站点给授权按钮，别的失败写一句 */
async function change(mutation: MockMutation): Promise<void> {
  actionError.value = "";
  busy.value = true;
  try {
    await mock.change(mutation);
    grant.value = false;
  } catch (failure) {
    const message = (failure as Error).message;
    if (needsSiteGrant(message)) grant.value = true;
    else actionError.value = message;
  } finally {
    busy.value = false;
  }
}

/** 授权这个站点（侧边栏里的点击算用户手势）：之后页面钩子在页面最开始注入，Mock 对最早的请求也生效 */
async function grantSite(): Promise<void> {
  if (!tab.value) return;
  const url = new URL(tab.value.url);
  const granted = await chrome.permissions.request({ origins: [`${url.protocol}//${url.hostname}/*`] }).catch(() => false);
  if (granted) {
    grant.value = false;
    sampledTab = null;
    await mock.reload();
    await syncSampling();
  }
}

/** 这一页是哪个环境（空间的站点设置里写的）：集名后面写“预发”这样的一个词 */
const environment = computed(() => {
  const env = locations.value.find((item) => item.environment)?.environment;
  return env ? " " + ({ dev: "开发", staging: "预发", prod: "线上" } as const)[env] : "";
});
const setOptions = computed(() => [
  ...sets.value.map((set) => ({
    value: set.id,
    label: set.name,
    hint: set.space === null ? "本机" : `${omemSpaces.value.find((item) => item.id === set.space)?.name ?? set.space}${environment.value}${set.revision ? ` · v${set.revision}` : " · 试用中"}`
  })),
  { value: "", label: "不用 Mock 集" }
]);
const extraSets = computed(() => Math.max(0, (state.value?.setIds.length ?? 0) - 1));

async function chooseSet(id: string): Promise<void> {
  await change({ kind: "sets", ids: id ? [id] : [] });
}

async function copyLink(): Promise<void> {
  actionError.value = "";
  try {
    const link = await mock.command("link", {});
    await navigator.clipboard.writeText(link);
    done.value = "复现链接复制好了：别人装了扩展、连着同一个 omem 打开，就是现在的场景。";
  } catch (failure) {
    actionError.value = (failure as Error).message;
  }
}

/** 回到默认：维度、开关、临时覆盖都清掉，每个接口回到第一个变体（流程留着，各有「重来」） */
async function resetChoice(): Promise<void> {
  const setId = currentSetId.value;
  const set = content.value;
  const choice = setId ? state.value?.selections[setId] : undefined;
  if (!setId || !set || !choice) return;
  for (const id of Object.keys(choice.dimensions)) await change({ kind: "dimension", setId, id, value: null });
  for (const item of set.content.switches) if (choice.switches[item.id]) await change({ kind: "switch", setId, id: item.id, on: false });
  for (const id of Object.keys(choice.overrides)) await change({ kind: "override", setId, id, value: null });
  for (const id of Object.keys(state.value?.drafts[setId] ?? {})) await change({ kind: "draft", setId, id, variant: null });
}

function openEntry(url: string): void {
  if (!tab.value) return;
  const target = new URL(url, tab.value.url).href;
  void chrome.tabs.update(tab.value.id, { url: target }).catch(() => undefined);
}

async function endTrial(): Promise<void> {
  await mock.command("endTrial", {}).catch((failure) => (actionError.value = (failure as Error).message));
}

/** 命中记录：最近的在上，最多 30 条；补丁没套上的标出来 */
const hitRows = computed(() => {
  const set = content.value;
  return mock.hits.value
    .slice(-30)
    .reverse()
    .map((hit) => {
      const api = set?.id === hit.setId ? set.content.interfaces.find((item) => item.id === hit.interfaceId) : undefined;
      let path = hit.url;
      try {
        path = new URL(hit.url).pathname;
      } catch {
        // 记录里的地址已经遮盖过，解析不了就原样显示
      }
      return {
        key: `${hit.at}-${hit.url}`,
        method: hit.method,
        path,
        variant: api?.variants.find((item) => item.id === hit.variantId)?.label ?? hit.variantId,
        reason: reasonLabel(hit.reason, set?.id === hit.setId ? set.content : undefined),
        time: shortTime(hit.at),
        patchMiss: hit.patchMiss,
        returned: hit.returned
      };
    });
});
const hitSummary = computed(() => {
  const ids = new Set(mock.hits.value.map((hit) => hit.setId + "/" + hit.interfaceId));
  const mocked = new Set(
    mock.hits.value
      .filter((hit) => {
        const entry = view.value?.compiled.find((item) => item.setId === hit.setId && item.interfaceId === hit.interfaceId);
        return entry ? !(variantKind(entry.variant) === "patch" && entry.variant.patch === undefined && !entry.variant.status) : true;
      })
      .map((hit) => hit.setId + "/" + hit.interfaceId)
  );
  return { all: ids.size, mocked: mocked.size };
});

async function send(): Promise<void> {
  if (await assist.send(text.value)) text.value = "";
}
const sendHint = computed(() => {
  if (!connected.value) return "连上 omem 才能和助手说";
  if (currentSetId.value?.startsWith("local-")) return "这个集只在这台浏览器：先在管理页存到 omem";
  return "助手会照接口代码和真实请求写，改动先给你看";
});
const assistLink = computed(() => (assist.current.value?.conversationId ? props.omem.webUrl(`/ask/${assist.current.value.conversationId}`) : null));
const devtoolsHint = ref(false);
</script>

<template>
  <div ref="root" class="side-body mk" data-testid="mock-page">
    <div class="side-scroll">
      <UiEmpty v-if="notWeb" icon="mock" title="这一页不是网页">Mock 只管 http 和 https 的网页。切到要看的网页，这里会跟着换。</UiEmpty>
      <UiSkeleton v-else-if="!mock.loaded.value" kind="row" :count="3" label="正在读这一页的 Mock" />
      <UiEmpty v-else-if="mock.error.value && !view" icon="warn" title="读不到这一页的 Mock">
        {{ mock.error.value }}
        <template #actions><UiButton size="sm" :busy="mock.loading.value" @click="mock.reload()">再读一次</UiButton></template>
      </UiEmpty>
      <template v-else-if="view && state">
        <div v-if="sets.length" class="mk-top">
          <UiCheckbox
            switch
            :model-value="state.enabled"
            :disabled="busy"
            aria-label="这个标签页的 Mock 总开关"
            data-testid="mock-enabled"
            @change="(on) => change({ kind: 'enabled', value: on })"
          />
          <UiSelect
            class="mk-set"
            size="sm"
            icon="mock"
            :model-value="currentSetId ?? ''"
            :options="setOptions"
            aria-label="用哪个 Mock 集"
            data-testid="mock-set-select"
            @change="(id) => chooseSet(String(id))"
          />
          <UiButton size="sm" variant="ghost" icon="copy" label="复制复现链接" :disabled="!currentSetId" data-testid="mock-copy-link" @click="copyLink" />
        </div>
        <p v-if="extraSets" class="mk-note">这一页同时用着 {{ extraSets + 1 }} 个集（复现链接带来的），后选的优先。</p>
        <p v-if="sets.length" class="mk-repo" data-testid="mock-repo">{{ connected ? repoLine : "" }}</p>

        <UiNotice v-if="!connected" tone="warn" data-testid="mock-offline">没连 omem：只能用这台浏览器里的本地集，和助手说要先在管理页连上 omem。</UiNotice>
        <UiNotice v-else-if="view.offline" tone="warn" data-testid="mock-cache">连不上 omem，用的是上次读到的缓存；改动要等连上以后再存。</UiNotice>
        <UiNotice v-if="grant" tone="warn" data-testid="mock-grant">
          {{ host }} 还没授权给扩展：Mock 和采样都要在页面里装钩子。
          <template #actions><UiButton size="xs" @click="grantSite">授权这个站点</UiButton></template>
        </UiNotice>
        <UiNotice v-if="state.runtime" tone="accent" data-testid="mock-runtime">
          这一页带着项目自己的 Mock（{{ state.runtime.runtime }} {{ state.runtime.version }}{{ state.runtime.enabled ? "" : "，没开" }}）。它登记的接口归它，其余的归这里。
        </UiNotice>
        <UiNotice v-if="state.notice" tone="warn" data-testid="mock-notice">{{ state.notice }}</UiNotice>
        <UiNotice v-if="trialId && !hasProposals" tone="accent" data-testid="mock-trial">
          正在这个标签页试用助手的改动（刷新页面也保留）。
          <template #actions><UiButton size="xs" data-testid="mock-trial-end" @click="endTrial">还原</UiButton></template>
        </UiNotice>
        <UiNotice v-if="actionError" tone="danger" role="alert">{{ actionError }}</UiNotice>
        <UiNotice v-if="done" tone="ok" @click="done = ''">{{ done }}</UiNotice>

        <UiEmpty v-if="!sets.length && !showSample" icon="mock" :title="`${host} 还没有 Mock`" data-testid="mock-empty">
          先把这一页现在的接口存下来，每个接口有一份“真实”的返回，在上面改；也可以直接跟助手说要什么数据。
          <template #actions>
            <UiButton size="sm" variant="primary" data-testid="mock-empty-sample" @click="showSample = true">存下这一页的接口</UiButton>
          </template>
        </UiEmpty>
        <UiEmpty v-else-if="!currentSetId && sets.length && !showSample" icon="mock" title="这个标签页没有选集">
          {{ host }} 上有 {{ sets.length }} 个集，在上面选一个；不选时请求照常发到真实接口。
        </UiEmpty>

        <MockSceneCard
          v-if="currentSetId && content"
          :set-id="currentSetId"
          :content="content.content"
          :choice="state.selections[currentSetId]"
          :drafts="state.drafts[currentSetId]"
          :collapsed="hasProposals && !sceneOpen"
          :busy="busy"
          @change="change"
          @reset="resetChoice"
          @expand="sceneOpen = true"
          @open="openEntry"
        />

        <div v-if="currentSetId" class="mk-hits-line">
          <button type="button" class="ui-link" :aria-expanded="showHits" data-testid="mock-hits-toggle" @click="showHits = !showHits">
            命中 {{ hitSummary.all }} 个接口 · {{ hitSummary.mocked }} 个用 Mock
          </button>
          <span class="ui-grow" />
          <button type="button" class="ui-link" @click="devtoolsHint = !devtoolsHint">在 DevTools 里编辑</button>
        </div>
        <p v-if="devtoolsHint" class="mk-note">在这个标签页按 F12，打开 omem 面板的「Mock」页：接口、变体、维度、场景都在那里改，存成新版本。</p>
        <ul v-if="showHits" class="mk-hits" aria-label="最近命中的接口" data-testid="mock-hits">
          <li v-if="!hitRows.length" class="ui-muted">还没有命中：刷新页面或在页面上点一点。</li>
          <li v-for="row in hitRows" :key="row.key" :class="{ 'is-miss': row.patchMiss }">
            <span class="ui-method mk-method">{{ row.method }}</span>
            <span class="ui-ellipsis mk-mono" :title="row.path">{{ row.path }}</span>
            <span class="mk-hit-time">{{ row.time }}</span>
            <span class="mk-hit-sub ui-ellipsis">
              {{ row.variant }} · {{ row.reason }}<template v-if="row.patchMiss"> · <b class="mk-miss">补丁没套上{{ row.returned ? "，给了原响应" : "，真实请求失败" }}</b></template>
            </span>
          </li>
        </ul>

        <MockSampleCard
          v-if="showSample"
          :mock="mock"
          :url="tab?.url ?? ''"
          :spaces="omemSpaces"
          :online="connected && !view.offline"
          @close="showSample = false"
          @saved="(message) => { showSample = false; done = message; }"
        />
        <UiButton v-else-if="sets.length" block size="sm" icon="image" data-testid="mock-sample-open" @click="showSample = true">把这一页现在的接口存成一个场景</UiButton>

        <MockAssist :assist="assist" :trial-id="trialId" :link="assistLink" @restore="endTrial" />
      </template>
    </div>

    <footer class="side-foot mk-foot">
      <!-- 点了「新对话」还没发：下一句带 fresh，omem 另起一段；不打扰，能撤销 -->
      <p v-if="assist.current.value?.fresh" class="mk-fresh" role="status" data-testid="mock-assist-fresh">
        <UiIcon name="spark" size="xs" /><span class="ui-grow">下一句会开一个新对话</span>
        <button v-if="assist.current.value.undo" type="button" class="ui-link" data-testid="mock-assist-fresh-undo" @click="assist.undoReset()">撤销</button>
      </p>
      <UiTextarea
        v-model="text"
        :rows="2"
        enter-submits
        placeholder="说要什么数据，例如：退款列表为空、账号没有退款权限"
        aria-label="和助手说"
        data-testid="mock-assist-text"
        @submit="send"
      />
      <UiNotice v-if="assist.sendError.value" tone="danger" role="alert">{{ assist.sendError.value }}</UiNotice>
      <div class="composer-actions">
        <p class="send-hint" :title="sendHint">{{ sendHint }}</p>
        <UiButton
          size="sm"
          variant="primary"
          icon="send"
          :busy="assist.sending.value"
          :disabled="!connected || !text.trim() || !tab"
          data-testid="mock-assist-send"
          @click="send"
        >发送</UiButton>
      </div>
    </footer>
  </div>
</template>
