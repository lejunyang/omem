<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import { loadPendingView, loadSidepanelView, normalizePendingView, saveSidepanelView, SIDEPANEL_PENDING_VIEW_KEY } from "../shared/sidepanel";
import UiBrand from "../shared/ui/icons/UiBrand.vue";
import UiButton from "../shared/ui/controls/UiButton.vue";
import UiDialogHost from "../shared/ui/UiDialogHost.vue";
import UiDot from "../shared/ui/feedback/UiDot.vue";
import UiSelect from "../shared/ui/controls/UiSelect.vue";
import ActBanner from "./act/ActBanner.vue";
import DemoBar from "./DemoBar.vue";
import HereConsent from "./here/HereConsent.vue";
import HereRow from "./here/HereRow.vue";
import HereSheet from "./here/HereSheet.vue";
import ConnectionMenu from "./ConnectionMenu.vue";
import ConversationSheet from "./conversation/ConversationSheet.vue";
import { provideConversation } from "./conversation/use-conversation";
import LoginPending from "./act/LoginPending.vue";
import { type PageStatus, SIDEPANEL_PAGE_IDS, SIDEPANEL_PAGES, type SidepanelPage } from "./pages";
import SideNav from "./SideNav.vue";
import { provideBridge } from "./act/use-bridge";
import { useDemo } from "./use-demo";
import { useOmem } from "./use-omem";
import { useHereWatches } from "./here/use-here-watches";
import { usePageContext } from "./here/use-page-context";

// omem 的侧边栏：这里只是壳（设计说明 chrome/docs/changes/surfaces/design.md 3.1）。从上到下：
// 连接行（连哪个 omem、发到哪个空间、演示、管理页）→ 横幅（演示中、助手等你批准）→「这一页」→ 六格导航 → 当前页。
// 连接的增删、登录在管理页（options/）；这里点连接名只弹出快速切换。
// 各页是什么、有几页在 pages.ts，页面自己的内容和状态在各自的组件里；有输入框的页自己把输入框固定在底部。

const omem = useOmem();
const chat = provideConversation(omem);
const lastConversation = chat.latest;
const conversationOpen = computed(() => !!chat.current.value);
const { status: omemStatus, active: omemActive, spaces: omemSpaces, space: omemSpace } = omem;
/** 演示（shared/demo.ts）：跨页的状态，进行中时各页的发送改成记进演示，所以放在壳里，传给各页。 */
const demo = useDemo(omem);
/** 助手浏览器通道（use-bridge.ts）：「操作」页和横幅读同一份；长连接也连在这里，侧边栏开着就算“侧边栏开着”。 */
provideBridge();
const showConnections = ref(false);
const demoOpening = ref(false);
const isOwner = computed(() => omemStatus.value.state === "ok" && omemStatus.value.me.id === "owner");
const spaceOptions = computed(() => omemSpaces.value.map((item) => ({ value: item.id, label: item.name })));
const dotTone = computed(() => ({ ok: "ok", error: "danger", checking: "ring", idle: "default" })[omemStatus.value.state] as "ok" | "danger" | "ring" | "default");

/** 「这一页」：后台在当前网页停留 3 秒后查，结果推过来（use-page-context.ts）。 */
const { state: here } = usePageContext(omem);
const hereOpen = ref(false);
/** 「这一页」上的观察任务（本地为准）：那一行的“观察 N”、单子里的暂停和跳转（use-here-watches.ts） */
const hereWatches = useHereWatches(here);

/** 单子里点了一条观察：切到「观察」页，定位到那一条 */
function openWatch(id: string): void {
  void hereWatches.focus(id);
  requested = true;
  show("watch", true);
}
// 换了一页就收起单子（单子里的是上一页的）
watch(
  () => here.value?.tabId + (here.value?.url ?? ""),
  () => (hereOpen.value = false)
);

const view = ref(SIDEPANEL_PAGES[0].id);
const statuses = reactive<Record<string, PageStatus>>({});
const current = computed(() => SIDEPANEL_PAGES.find((page) => page.id === view.value) ?? SIDEPANEL_PAGES[0]);
const persistentPages = SIDEPANEL_PAGES.filter((page) => page.persistent);

/** 切到某一页；save 为 true 时记成“上次停的那一页”。自动切的（正在录制）不记，录完下次打开不会还停在录制。 */
function show(id: string, save: boolean): void {
  if (!SIDEPANEL_PAGE_IDS.includes(id)) return;
  view.value = id;
  hereOpen.value = false;
  // 「操作」页可能有待批准的请求，键盘切页或从提示条跳转后也要能直接看到。
  if (conversationOpen.value) chat.close();
  if (save) void saveSidepanelView(chrome.storage.local, id).catch(() => undefined);
}

// 打开时显示哪一页，优先级：打开时明确要的（omem-side:open 带 view）> 正在进行的（preferWhenLive）> 上次停的 > 第一页。
// 页面报状态和读 storage 谁先到不一定，所以 settled 之前先把“正在进行”记下来。
let settled = false;
let requested = false;
let liveAtOpen: string | null = null;
const reported = new Set<string>();

function onStatus(page: SidepanelPage, status: PageStatus): void {
  statuses[page.id] = status;
  if (reported.has(page.id)) return;
  reported.add(page.id);
  if (!page.preferWhenLive || !status.live) return;
  if (!settled) liveAtOpen = page.id;
  else if (!requested) show(page.id, false);
}

// 侧边栏开着时又被要求显示某一页（页面里的「侧边栏」按钮）：从 session storage 的变化收到。
// 监听要在读之前装上：写入发生在读之前就读得到，发生在读之后就从这里收到，两头都不漏。
let windowId: number | undefined;
const onStorageChanged = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
  if (area !== "session" || !(SIDEPANEL_PENDING_VIEW_KEY in changes)) return;
  const pending = normalizePendingView(changes[SIDEPANEL_PENDING_VIEW_KEY].newValue, SIDEPANEL_PAGE_IDS, windowId, Date.now());
  if (!pending) return;
  requested = true;
  show(pending, true);
};
chrome.storage.onChanged.addListener(onStorageChanged);
onBeforeUnmount(() => chrome.storage.onChanged.removeListener(onStorageChanged));

onMounted(async () => {
  windowId = (await chrome.windows.getCurrent().catch(() => undefined))?.id;
  const [pending, stored] = await Promise.all([
    chrome.storage.session ? loadPendingView(chrome.storage.session, SIDEPANEL_PAGE_IDS, windowId, Date.now()) : Promise.resolve(null),
    loadSidepanelView(chrome.storage.local, SIDEPANEL_PAGE_IDS)
  ]);
  settled = true;
  if (requested) return; // 等待期间已经从 onChanged 收到了要显示的页，或本人已经点了某一页
  if (pending) {
    requested = true;
    show(pending, true);
  } else if (liveAtOpen) show(liveAtOpen, false);
  else if (stored) show(stored, false);
});

/** 本人自己点了某一页：之后读到的上次页面、正在进行的页都不再把它切走。 */
function choose(id: string): void {
  requested = true;
  show(id, true);
}

/** 扩展的管理页（manifest 的 options_page）：已经开着就切过去，不再开一个。 */
function openAdmin(): void {
  showConnections.value = false;
  void chrome.runtime.openOptionsPage();
}

/** 点连接名：没有连接时直接去管理页加一条；有就弹出快速切换。 */
function onChip(): void {
  if (!omem.connections.value.length) return openAdmin();
  showConnections.value = !showConnections.value;
}

function closeMenu(): void {
  showConnections.value = false;
  document.querySelector<HTMLElement>("[data-testid=omem-connection]")?.focus();
}

function relogin(): void {
  const status = omemStatus.value;
  if (status.state === "error" && status.relogin && omemActive.value) void omem.login(omemActive.value.id).catch(() => undefined);
  else void omem.check();
}
</script>

<template>
  <main class="side">
    <!-- 连接行：品牌、连接（点开管理）、发到哪个空间、演示。320 宽时藏掉人名和“发到”两个字 -->
    <header class="side-head">
      <UiBrand class="side-brand" :size="22" />
      <button
        class="omem-chip"
        type="button"
        data-testid="omem-connection"
        :aria-expanded="omem.connections.value.length ? showConnections : undefined"
        :aria-haspopup="omem.connections.value.length ? 'menu' : undefined"
        :title="omemActive ? '切换连接' : '在管理页连接 omem'"
        @click="onChip"
      >
        <UiDot class="omem-dot" :class="`is-${omemStatus.state}`" :tone="dotTone" />
        <span class="omem-chip-name">{{ omemActive ? omemActive.name : "连接 omem" }}</span>
        <small v-if="omemStatus.state === 'ok'">{{ omemStatus.me.name }}</small>
      </button>
      <span class="ui-grow" />
      <UiButton v-if="omemStatus.state === 'error'" size="xs" variant="ghost" @click="relogin">{{ omemStatus.relogin ? "登录" : "重试" }}</UiButton>
      <span v-if="spaceOptions.length" class="side-space">
        <span class="side-space-label">发到</span>
        <UiSelect variant="inline" size="sm" :model-value="omemSpace" :options="spaceOptions" aria-label="发到哪个空间" data-testid="omem-space" @change="(id) => omem.setSpace(String(id))" />
      </span>
      <UiButton
        v-if="lastConversation" size="sm" variant="ghost" icon="chat" data-testid="conversation-reopen"
        :aria-expanded="conversationOpen" :label="conversationOpen ? '收起对话' : '打开最近的对话'"
        @click="conversationOpen ? chat.close() : chat.open({ conversationId: lastConversation })"
      />
      <UiButton
        v-if="isOwner && !demo.current.value"
        size="sm"
        variant="ghost"
        icon="film"
        :class="{ 'is-on': demoOpening }"
        data-testid="demo-open"
        :aria-expanded="demoOpening"
        title="把一件事做给助手看：在页面上选的内容、录制和你在飞书里发的消息都记进一次演示，结束时整理成技能或经验"
        @click="demoOpening = !demoOpening"
      >
        <span class="side-demo-label">演示</span>
      </UiButton>
      <UiButton size="sm" variant="ghost" icon="gear" label="管理页：连接、站点、设置" data-testid="open-admin" @click="openAdmin" />
    </header>
    <ConnectionMenu v-if="showConnections" :omem="omem" @close="closeMenu" @manage="openAdmin" />
    <LoginPending :omem="omem" />
    <DemoBar v-model:opening="demoOpening" :omem="omem" :demo="demo" />
    <ActBanner :hidden="view === 'act'" @open="choose('act')" />

    <!-- 没同意过的站点：在「这一页」的位置问一句（HereConsent.vue），同意或排除后后台推来新状态，换回那一行 -->
    <HereConsent v-if="here?.skip === 'consent' && here.site" :site="here.site" />
    <HereRow v-else :state="here" :open="hereOpen" :watch-count="hereWatches.count.value" @toggle="hereOpen = !hereOpen" />
    <SideNav :pages="SIDEPANEL_PAGES" :current="view" :statuses="statuses" @choose="choose" />

    <div class="side-pages">
      <!-- 常驻的页面一直挂着（v-show）：切走时计时、草稿、角标都不断；其余的第一次打开才创建，之后保留 -->
      <div
        v-for="page in persistentPages"
        v-show="view === page.id"
        :key="page.id"
        class="side-page"
        role="tabpanel"
        :aria-label="page.title"
        :data-page="page.id"
      >
        <component :is="page.component" :omem="omem" :demo="demo" @status="(status: PageStatus) => onStatus(page, status)" />
      </div>
      <div v-if="!current.persistent" class="side-page" role="tabpanel" :aria-label="current.title" :data-page="current.id">
        <KeepAlive>
          <component :is="current.component" :key="current.id" :omem="omem" :demo="demo" @status="(status: PageStatus) => onStatus(current, status)" />
        </KeepAlive>
      </div>
      <HereSheet :open="hereOpen" :result="here?.result ?? null" :web-url="omem.webUrl" :watches="hereWatches" @close="hereOpen = false" @open-watch="openWatch" />
      <ConversationSheet />
    </div>
    <UiDialogHost />
  </main>
</template>
