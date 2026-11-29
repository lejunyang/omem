<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref } from "vue";
import { loadPendingView, loadSidepanelView, normalizePendingView, saveSidepanelView, SIDEPANEL_PENDING_VIEW_KEY } from "../shared/sidepanel";
import DemoBar from "./DemoBar.vue";
import OmemConnections from "./OmemConnections.vue";
import { type PageStatus, SIDEPANEL_PAGE_IDS, SIDEPANEL_PAGES, type SidepanelPage } from "./pages";
import { useDemo } from "./use-demo";
import { useOmem } from "./use-omem";

// omem 的侧边栏：这里只是壳。顶部是 omem 的连接（连哪个 omem、发到哪个空间），下面是演示横幅、
// 页面导航和当前页面。各页是什么、有几页在 pages.ts，页面自己的内容和状态在各自的组件里。

const omem = useOmem();
const { status: omemStatus, active: omemActive, spaces: omemSpaces, space: omemSpace } = omem;
/** 演示（shared/demo.ts）：跨页的状态，进行中时各页的发送改成记进演示，所以放在壳里，传给各页。 */
const demo = useDemo(omem);
const showConnections = ref(false);

const view = ref(SIDEPANEL_PAGES[0].id);
const statuses = reactive<Record<string, PageStatus>>({});
const current = computed(() => SIDEPANEL_PAGES.find((page) => page.id === view.value) ?? SIDEPANEL_PAGES[0]);
const persistentPages = SIDEPANEL_PAGES.filter((page) => page.persistent);
const tabRefs = new Map<string, HTMLElement>();

function setTabRef(id: string, element: unknown): void {
  if (element instanceof HTMLElement) tabRefs.set(id, element);
  else tabRefs.delete(id);
}

/** 切到某一页；save 为 true 时记成“上次停的那一页”。自动切的（正在录制）不记，录完下次打开不会还停在录制。 */
function show(id: string, save: boolean): void {
  if (!SIDEPANEL_PAGE_IDS.includes(id)) return;
  view.value = id;
  if (save) void saveSidepanelView(chrome.storage.local, id).catch(() => undefined);
  // 页面多了导航会横向滚动：把当前页的标签滚进可见范围
  void nextTick(() => tabRefs.get(id)?.scrollIntoView({ block: "nearest", inline: "nearest" }));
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

/** 导航用左右方向键切页（tablist 的习惯），Home / End 到头尾。 */
function onNavKey(event: KeyboardEvent): void {
  const index = SIDEPANEL_PAGE_IDS.indexOf(view.value);
  const last = SIDEPANEL_PAGE_IDS.length - 1;
  const next = { ArrowRight: index + 1, ArrowLeft: index - 1, Home: 0, End: last }[event.key];
  if (next === undefined) return;
  event.preventDefault();
  const id = SIDEPANEL_PAGE_IDS[(next + SIDEPANEL_PAGE_IDS.length) % SIDEPANEL_PAGE_IDS.length];
  choose(id);
  void nextTick(() => tabRefs.get(id)?.focus());
}
</script>

<template>
  <main class="side">
    <header class="side-header">
      <span class="side-brand" aria-hidden="true" title="omem">o</span>
      <button class="omem-chip" type="button" data-testid="omem-connection" :title="omemActive ? '切换或管理连接' : '连接 omem'" @click="showConnections = true">
        <i class="omem-dot" :class="`is-${omemStatus.state}`" aria-hidden="true" />
        <span>{{ omemActive ? omemActive.name : "连接 omem" }}</span>
        <small v-if="omemStatus.state === 'ok'" class="muted">{{ omemStatus.me.name }}</small>
      </button>
      <select
        v-if="omemSpaces.length"
        class="preset-select omem-space"
        :value="omemSpace"
        title="发送到哪个空间"
        aria-label="空间"
        @change="omem.setSpace(($event.target as HTMLSelectElement).value)"
      >
        <option v-for="item in omemSpaces" :key="item.id" :value="item.id">{{ item.name }}</option>
      </select>
      <button v-if="omemStatus.state === 'error'" class="button button-ghost" type="button" @click="omemStatus.relogin && omemActive ? omem.login(omemActive.id) : omem.check()">
        {{ omemStatus.relogin ? "登录" : "重试" }}
      </button>
    </header>
    <OmemConnections v-if="showConnections" :omem="omem" @close="showConnections = false" />
    <DemoBar :omem="omem" :demo="demo" />

    <!-- 页面导航：页面多了横向滚动，不挤压标签（chrome/AGENTS.md 样式规则） -->
    <nav class="side-nav" role="tablist" aria-label="侧边栏的页面" @keydown="onNavKey">
      <button
        v-for="page in SIDEPANEL_PAGES"
        :key="page.id"
        :ref="(element) => setTabRef(page.id, element)"
        class="side-tab"
        :class="{ 'is-active': view === page.id }"
        type="button"
        role="tab"
        :aria-selected="view === page.id"
        :tabindex="view === page.id ? 0 : -1"
        :title="page.hint"
        :data-testid="`side-tab-${page.id}`"
        @click="choose(page.id)"
      >
        {{ page.title }}<span v-if="statuses[page.id]?.count" class="side-tab-count">{{ statuses[page.id]!.count }}</span>
        <i v-if="statuses[page.id]?.live" class="rec-dot is-live" :aria-label="page.liveLabel ?? '进行中'" />
      </button>
    </nav>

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
  </main>
</template>
