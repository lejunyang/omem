<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import { ASSISTANT_SITES_STORAGE_KEY, loadAssistantSites, normalizeAssistantSites } from "../../shared/bridge/assistant-sites";
import { attentionCount, bridgeMode, operating, type BridgePendingView, type BridgeTaskView } from "../../shared/bridge/bridge-view";
import UiButton from "../../shared/ui/controls/UiButton.vue";
import UiCountDot from "../../shared/ui/feedback/UiCountDot.vue";
import UiEmpty from "../../shared/ui/feedback/UiEmpty.vue";
import UiIcon from "../../shared/ui/icons/UiIcon.vue";
import UiNotice from "../../shared/ui/feedback/UiNotice.vue";
import UiSkeleton from "../../shared/ui/feedback/UiSkeleton.vue";
import ActPending from "./ActPending.vue";
import ActPresence from "./ActPresence.vue";
import ActRecent from "./ActRecent.vue";
import ActTask from "./ActTask.vue";
import type { PageStatus } from "../pages";
import type { DemoContext } from "../use-demo";
import type { OmemContext } from "../use-omem";
import { openSitesAdmin, showTab, useBridge } from "./use-bridge";

// 侧边栏的「操作」页（设计稿 side-act-*，设计说明 3.4，方案 docs/v2/adapters/browser-extension.md 第三节「本人看得见、停得下」、第四节）：
// 从上到下：在不在场 → 等你处理（登录框、验证码）→ 正在做的任务 → 等你批准 → 最近的记录。
// 状态全在后台（background/bridge/bridge-service.ts），经壳里的 provideBridge 收广播；这里只画和发命令（暂停、继续、停下、批准、拒绝）。
// 导航角标：等批准 + 等登录的数（提醒色）；助手正在操作、没有要你动手的时候一个蓝点。

const props = defineProps<{ omem: OmemContext; demo: DemoContext }>();
const emit = defineEmits<{ status: [status: PageStatus] }>();
const bridge = useBridge();
const { state, loaded } = bridge;
const { status: omemStatus } = props.omem;

const mode = computed(() => bridgeMode(state.value, omemStatus.value.state === "ok"));
const tasks = computed(() => (state.value?.tasks ?? []) as BridgeTaskView[]);
const logins = computed(() => tasks.value.filter((task) => task.phase === "login"));
// 要打开名单外站点、等你决定的任务（后台 phase site）：只这一次 / 加进名单 / 不允许
const siteAsks = computed(() => tasks.value.filter((task) => task.phase === "site" && task.site));
const pending = computed(() => (state.value?.pending ?? []) as BridgePendingView[]);
const busy = reactive<Record<string, boolean>>({});
const notice = ref("");

watch(
  state,
  (value) => {
    const count = attentionCount(value);
    emit("status", count ? { count, tone: "warn" } : operating(value) ? { dot: "accent" } : {});
  },
  { immediate: true, deep: true }
);

// 名单里有几个站点（空状态的按钮写“允许助手使用的站点 · 2 个”）：读 storage，管理页改了跟着变
const sites = ref<string[]>([]);
const onStorage = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
  if (area === "local" && ASSISTANT_SITES_STORAGE_KEY in changes) sites.value = normalizeAssistantSites(changes[ASSISTANT_SITES_STORAGE_KEY].newValue);
};
onMounted(async () => {
  chrome.storage.onChanged.addListener(onStorage);
  sites.value = await loadAssistantSites(chrome.storage.local).catch(() => []);
});
onBeforeUnmount(() => chrome.storage.onChanged.removeListener(onStorage));

// 任务所在标签页的标题（“在哪个标签页”）：任务的标签页变了才去读
const tabTitles = reactive<Record<number, string>>({});
watch(
  () => tasks.value.map((task) => task.tabId).filter((id): id is number => id !== undefined).join(","),
  async (ids) => {
    for (const id of ids ? ids.split(",").map(Number) : []) {
      const tab = await chrome.tabs.get(id).catch(() => undefined);
      if (tab) tabTitles[id] = tab.title || tab.url || "";
    }
  },
  { immediate: true }
);

/** 跑一个命令：同一件事同时只跑一个，失败写在页面上方（后台回的话照原样，例如“这条审批已结束，请刷新列表”）。 */
async function run(key: string, action: () => Promise<void>): Promise<void> {
  if (busy[key]) return;
  busy[key] = true;
  notice.value = "";
  try {
    await action();
  } catch (failure) {
    notice.value = (failure as Error).message;
    // 审批已在别处答过：重读一次，让这一条消失
    void bridge.refresh();
  } finally {
    busy[key] = false;
  }
}

function control(task: BridgeTaskView, action: "pause" | "resume" | "stop"): void {
  void run(task.taskId, () => bridge.run({ type: "omem-bridge:control", taskId: task.taskId, action }));
}

function answerSite(task: BridgeTaskView, choice: "once" | "always" | "deny"): void {
  if (!task.site) return;
  void run(`site-${task.taskId}`, () => bridge.run({ type: "omem-bridge:site", taskId: task.taskId, host: task.site!.host, choice }));
}

function answer(item: BridgePendingView, approved: boolean, choice?: 0 | 1): void {
  void run(item.askId, () => bridge.run({ type: "omem-bridge:answer", askId: item.askId, approved, ...(approved && choice !== undefined ? { choice } : {}) }));
}

function show(task: BridgeTaskView): void {
  if (task.tabId !== undefined) void showTab(task.tabId).catch((failure) => (notice.value = (failure as Error).message));
}

function openAdmin(): void {
  void chrome.runtime.openOptionsPage().catch(() => undefined);
}
</script>

<template>
  <div class="side-body act-page" data-testid="act-page" :data-mode="mode">
    <div class="side-scroll">
      <UiSkeleton v-if="!loaded" kind="row" :count="3" label="正在读助手的操作" />
      <!-- 功能没开：名单为空，后台不登记、不领任务 -->
      <UiEmpty v-else-if="mode === 'off'" icon="hand" title="助手还不能操作这台浏览器" data-testid="act-off">
        先在管理页「允许助手使用的站点」里加上站点。加进去的站点，助手可以读页面、替你点和填，用的是你在这台浏览器里的登录；写请求你在场时放行，不在场时没见过的要你批准。名单之外的站点，助手什么都不做。
        <template #actions>
          <UiButton size="sm" variant="primary" data-testid="act-open-sites" @click="openSitesAdmin">去加站点</UiButton>
        </template>
      </UiEmpty>
      <template v-else>
        <ActPresence v-if="state" :presence="state.presence" />
        <UiNotice v-if="mode === 'no-omem'" tone="warn" class="side-notice" data-testid="act-no-omem">
          没连上 omem：助手要经 omem 派活给这台浏览器。连上以后这里会列出它在做什么。
          <template #actions><UiButton size="xs" @click="openAdmin">打开管理页</UiButton></template>
        </UiNotice>
        <UiNotice v-else-if="mode === 'reconnecting'" tone="warn" class="side-notice" data-testid="act-reconnecting">
          和 omem 的通道断了，正在重连<template v-if="state?.error">（{{ state.error }}）</template>。重连上之前助手派不了新的事。
        </UiNotice>
        <UiNotice v-else-if="mode === 'connecting'" class="side-notice" data-testid="act-connecting">正在连 omem…</UiNotice>
        <UiNotice v-if="notice" tone="danger" class="side-notice" data-testid="act-notice">{{ notice }}</UiNotice>

        <!-- 等你处理：页面出现登录框、验证码 -->
        <section v-for="task in logins" :key="`login-${task.taskId}`" class="act-login" data-testid="act-login" role="alert">
          <h2><UiIcon name="lock" size="sm" />助手停在这里等你登录</h2>
          <p>{{ task.message || "页面上出现了登录框或验证码" }}。已把{{ task.tabId !== undefined && tabTitles[task.tabId] ? `「${tabTitles[task.tabId]}」` : "这个标签页" }}切到前台；处理好以后点继续，助手重新检查页面再接着做。</p>
          <div class="act-login-acts">
            <UiButton size="sm" variant="primary" :busy="busy[task.taskId]" data-testid="act-login-resume" @click="control(task, 'resume')">我处理好了，继续</UiButton>
            <UiButton size="sm" :disabled="busy[task.taskId]" data-testid="act-login-stop" @click="control(task, 'stop')">停下</UiButton>
            <span class="ui-grow" />
            <UiButton v-if="task.tabId !== undefined" size="sm" variant="ghost" @click="show(task)">看这个标签页</UiButton>
          </div>
        </section>

        <!-- 等你决定：助手要打开名单外的站点（点了去别的站点的链接、或要它去那里做事） -->
        <section v-for="task in siteAsks" :key="`site-${task.taskId}`" class="act-login act-site" data-testid="act-site" :data-host="task.site!.host" role="alert">
          <h2><UiIcon name="globe" size="sm" />助手要打开名单外的站点</h2>
          <p><code class="act-site-host">{{ task.site!.host }}</code> 不在「允许助手使用的站点」里。允许以后，助手可以在这个站点上读页面、替你点和填，用你在这台浏览器里的登录；写请求照常按规则判定。</p>
          <p class="act-site-url" :title="task.site!.url">{{ task.site!.url }}</p>
          <div class="act-login-acts">
            <UiButton size="sm" variant="primary" :busy="busy[`site-${task.taskId}`]" data-testid="act-site-once" @click="answerSite(task, 'once')">只这一次</UiButton>
            <UiButton size="sm" :disabled="busy[`site-${task.taskId}`]" data-testid="act-site-always" @click="answerSite(task, 'always')">加进名单</UiButton>
            <UiButton size="sm" variant="ghost" :disabled="busy[`site-${task.taskId}`]" data-testid="act-site-deny" @click="answerSite(task, 'deny')">不允许</UiButton>
          </div>
        </section>

        <ActTask
          v-for="task in tasks"
          :key="task.taskId"
          :task="task"
          :tab-title="task.tabId !== undefined ? tabTitles[task.tabId] : undefined"
          :web-url="props.omem.webUrl(`/runs/${task.runId}`)"
          :busy="busy[task.taskId]"
          @control="(action) => control(task, action)"
          @show="show(task)"
        />

        <section v-if="pending.length" class="act-pending-group" aria-label="等你批准">
          <div class="side-ph"><h2>等你批准</h2><UiCountDot :count="pending.length" tone="warn" /><span class="ui-grow" /></div>
          <ul class="act-pending-list" data-testid="act-pending-list">
            <ActPending v-for="item in pending" :key="item.askId" :item="item" :busy="busy[item.askId]" @answer="(approved, choice) => answer(item, approved, choice)" />
          </ul>
        </section>

        <UiEmpty v-if="mode !== 'busy'" icon="hand" class="act-empty" title="助手没在这个浏览器里操作" data-testid="act-idle">
          助手在你的 Chrome 里读页面、点、填时，这里显示它做到哪一步，要批准的写请求也在这里。
          <template #actions>
            <UiButton size="sm" data-testid="act-sites" @click="openSitesAdmin">允许助手使用的站点 · {{ sites.length }} 个</UiButton>
          </template>
          <template v-if="state?.browser.name" #hint>这台浏览器在 omem 里叫「{{ state.browser.name }}」，可以在管理页改。</template>
        </UiEmpty>

        <ActRecent v-if="state && (state.recent.length || mode === 'busy')" :records="state.recent" />
      </template>
    </div>
  </div>
</template>

<style>
.act-login {
  display: grid;
  gap: 8px;
  min-width: 0;
  padding: 11px 12px;
  border-radius: var(--radius);
  background: var(--warn-soft);
}
.act-login h2 {
  display: flex;
  gap: 6px;
  align-items: center;
  color: var(--ink);
  font-size: 13.5px;
  font-weight: 650;
}
.act-login h2 .ui-icon {
  color: var(--warn);
}
.act-login p {
  color: var(--ink-2);
  font-size: 12.5px;
}
.act-site-host {
  padding: 0 4px;
  border-radius: 4px;
  background: var(--panel);
  color: var(--ink);
  font-family: var(--mono);
  font-size: 12px;
  overflow-wrap: anywhere;
}
.act-login p.act-site-url {
  overflow: hidden;
  color: var(--muted);
  font-size: 11.5px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.act-login-acts {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
}
.act-pending-group {
  display: grid;
  gap: 6px;
  min-width: 0;
}
.act-pending-list {
  display: grid;
  gap: 8px;
  margin: 0;
  padding: 0;
  list-style: none;
}
.act-empty {
  padding-top: 24px;
}
</style>
