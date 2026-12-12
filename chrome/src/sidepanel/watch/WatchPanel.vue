<script setup lang="ts">
import { computed, nextTick, reactive, ref, watch } from "vue";
import type { WatchOutcome } from "../../shared/watch/watch-messages";
import { WATCH_MAX_TASKS, type ElsewhereWatch, type WatchPatch, type WatchTask } from "../../shared/watch/watch-task";
import { confirmDialog } from "../../shared/ui/dialog";
import UiButton from "../../shared/ui/controls/UiButton.vue";
import UiEmpty from "../../shared/ui/feedback/UiEmpty.vue";
import UiNotice from "../../shared/ui/feedback/UiNotice.vue";
import UiSkeleton from "../../shared/ui/feedback/UiSkeleton.vue";
import type { PageStatus } from "../pages";
import type { DemoContext } from "../use-demo";
import type { OmemContext } from "../use-omem";
import { originOf, useWatch } from "./use-watch";
import WatchItem from "./WatchItem.vue";

// 侧边栏的「观察」页（设计稿 side-watch，方案 docs/v2/adapters/browser-extension.md 第五节）：
// 分“这一页上的”和“别的页面”，一个任务一张卡（WatchItem）；数据、跟着标签页走、页面上的标记在 use-watch.ts。
// 变了以后由 omem 那边的规则判断要不要通知本人：每张卡上的「规则」链到 omem 规则页上那条规则（改怎么通知）。
// 导航角标：有失效、没权限这类要处理的用提醒色的数，否则这一页上有任务时一个蓝点。
// omem 上有、这台浏览器没有的（别的浏览器建的）按地址一样分组，标出来、只读，给「也在这台浏览器上观察」。

type AnyTask = WatchTask | ElsewhereWatch;

const props = defineProps<{ omem: OmemContext; demo: DemoContext }>();
const emit = defineEmits<{ status: [status: PageStatus] }>();
const { status: omemStatus, active: omemActive } = props.omem;

const watchData = useWatch();
const { groups, tasks, elsewhere, loaded, error, now, focus, grantOrigin, navStatus, target } = watchData;
const busy = reactive<Record<string, boolean>>({});
const results = reactive<Record<string, { outcome?: WatchOutcome; changed: boolean; error?: string; note?: string } | null>>({});
const notice = ref("");
const focusedId = ref<string | null>(null);
const timers = new Map<string, number>();

watch(navStatus, (status) => emit("status", status), { immediate: true });

// 点了页面上的胶囊、提示上的“去侧边栏看”：定位到那一条，闪两秒
watch(
  () => [focus.value?.at, tasks.value.length, elsewhere.value.length] as const,
  async () => {
    const id = focus.value?.id;
    if (!id || ![...tasks.value, ...elsewhere.value].some((task) => task.id === id)) return;
    focus.value = null;
    focusedId.value = null;
    await nextTick();
    focusedId.value = id;
    window.setTimeout(() => focusedId.value === id && (focusedId.value = null), 2400);
  }
);

const connected = computed(() => omemStatus.value.state === "ok");
const offlineText = computed(() => {
  if (!omemActive.value) return "观察要连着 omem：变化由 omem 判断要不要通知你。先在管理页连上 omem。";
  if (omemStatus.value.state === "error") return `没连上 omem：已有的照样在看，变化等连上以后补发；新建、修改和删除要等连上。`;
  return "";
});
const grantHost = computed(() => (grantOrigin.value ? grantOrigin.value.replace(/^https?:\/\//, "").replace(/\/\*$/, "") : ""));
const total = computed(() => tasks.value.length);
/** 空状态只看本地和别处的都没有：只有别处的时也要列出来 */
const shownTotal = computed(() => tasks.value.length + elsewhere.value.length);

function ruleHref(task: AnyTask): string | null {
  return task.ruleId ? props.omem.webUrl(`/rules?id=${encodeURIComponent(task.ruleId)}`) : null;
}

/** 跑一个动作：同一条同时只跑一个，失败的话写在页面上方 */
async function run(id: string, action: () => Promise<void>): Promise<void> {
  if (busy[id]) return;
  busy[id] = true;
  notice.value = "";
  try {
    await action();
  } catch (failure) {
    notice.value = (failure as Error).message;
  } finally {
    busy[id] = false;
  }
}

function showResult(id: string, result: { outcome?: WatchOutcome; changed: boolean; error?: string; note?: string }): void {
  results[id] = result;
  window.clearTimeout(timers.get(id));
  timers.set(id, window.setTimeout(() => (results[id] = null), 6000));
}

function check(task: AnyTask): void {
  void run(task.id, async () => {
    try {
      const before = task.lastChangedAt;
      const { task: after, outcome } = await watchData.check(task.id);
      showResult(task.id, { outcome, changed: after.lastChangedAt !== before });
    } catch (failure) {
      showResult(task.id, { changed: false, error: (failure as Error).message });
    }
  });
}

function pause(task: AnyTask, paused: boolean): void {
  void run(task.id, () => watchData.setPaused(task.id, paused));
}

function save(task: AnyTask, patch: WatchPatch): void {
  void run(task.id, () => watchData.update(task.id, patch));
}

async function remove(task: AnyTask): Promise<void> {
  const ok = await confirmDialog("删掉这个观察？", {
    message: `「${task.condition}」：扩展不再看这一块，omem 里对应的规则也一起删掉。`,
    okText: "删除",
    danger: true
  });
  if (ok) await run(task.id, () => watchData.remove(task.id));
}

/** 本地的按任务高亮（别的页面先打开）；别的浏览器建的只在当前页上按 omem 给的定位标出来 */
function highlight(task: AnyTask): void {
  void run(task.id, () => ("elsewhere" in task ? watchData.locate(task) : watchData.highlight(task)));
}

function relocate(task: AnyTask): void {
  void run(task.id, () => watchData.relocate(task));
}

function grant(task: AnyTask): void {
  void watchData.grant(originOf(task.url));
}

/** 也在这台浏览器上观察：找不到那一块时转成在页面上重新选，告诉本人去页面上选 */
function adopt(task: AnyTask): void {
  if (!("elsewhere" in task)) return;
  void run(task.id, async () => {
    const done = await watchData.adopt(task);
    if (done === "pick") showResult(task.id, { changed: false, note: "在页面上选好要观察的那一块，选好就在这台浏览器上接着观察" });
    else showResult(task.id, { changed: false, note: "已经接手：这台浏览器也会按间隔看这一块" });
  });
}

function openAdmin(): void {
  void chrome.runtime.openOptionsPage().catch(() => undefined);
}

async function startPick(): Promise<void> {
  notice.value = "";
  try {
    await watchData.startPick();
  } catch (failure) {
    notice.value = (failure as Error).message;
  }
}
</script>

<template>
  <div class="side-body watch-page" data-testid="watch-page">
    <div class="side-scroll">
      <UiNotice v-if="offlineText" tone="warn" class="side-notice" data-testid="watch-offline">
        {{ offlineText }}
        <template v-if="!omemActive" #actions>
          <UiButton size="xs" @click="openAdmin">打开管理页</UiButton>
        </template>
      </UiNotice>
      <UiNotice v-if="grantOrigin" tone="warn" class="side-notice" data-testid="watch-grant-request">
        要观察 {{ grantHost }} 上的内容，先授权扩展访问这个站点：它要定时打开、读这一页。授权以后回到页面再点一次「观察这里」。
        <template #actions>
          <UiButton size="xs" variant="primary" data-testid="watch-grant-site" @click="watchData.grant(grantOrigin!)">授权 {{ grantHost }}</UiButton>
          <UiButton size="xs" variant="ghost" @click="grantOrigin = null">不用了</UiButton>
        </template>
      </UiNotice>
      <UiNotice v-if="notice" tone="danger" class="side-notice" data-testid="watch-notice">{{ notice }}</UiNotice>

      <UiSkeleton v-if="!loaded" kind="row" :count="3" label="正在读观察的内容" />
      <UiEmpty v-else-if="error && !shownTotal" icon="warn" title="读不到观察的内容">
        {{ error }}
        <template #actions>
          <UiButton size="sm" @click="watchData.reload()">再读一次</UiButton>
        </template>
      </UiEmpty>
      <UiEmpty v-else-if="!shownTotal" icon="watch" class="watch-empty" title="还没有观察的内容" data-testid="watch-empty">
        在「选择」里选中一块，点「观察这里」，写一句“变成什么样叫我”。扩展按间隔自己看，没变不打扰 omem；变了交给 omem 判断要不要通知你。
        <template #actions>
          <UiButton size="sm" variant="primary" :disabled="!target" data-testid="watch-start-pick" @click="startPick">去选一块</UiButton>
        </template>
      </UiEmpty>
      <template v-else>
        <section v-if="groups.here.length" class="watch-group" aria-label="这一页上的">
          <div class="side-ph"><h2>这一页上的</h2><span class="ui-grow">{{ groups.here.length }} 个</span></div>
          <ul class="watch-list" data-testid="watch-here">
            <WatchItem
              v-for="task in groups.here"
              :key="task.id"
              :task="task"
              :here="true"
              :now="now"
              :focused="focusedId === task.id"
              :rule-href="ruleHref(task)"
              :result="results[task.id]"
              :busy="!!busy[task.id]"
              @check="check(task)"
              @pause="(paused) => pause(task, paused)"
              @remove="remove(task)"
              @save="(patch) => save(task, patch)"
              @highlight="highlight(task)"
              @relocate="relocate(task)"
              @grant="grant(task)"
              @adopt="adopt(task)"
            />
          </ul>
        </section>
        <section v-if="groups.other.length" class="watch-group" aria-label="别的页面">
          <div class="side-ph"><h2>别的页面</h2><span class="ui-grow">{{ groups.other.length }} 个</span></div>
          <ul class="watch-list" data-testid="watch-other">
            <WatchItem
              v-for="task in groups.other"
              :key="task.id"
              :task="task"
              :here="false"
              :now="now"
              :focused="focusedId === task.id"
              :rule-href="ruleHref(task)"
              :result="results[task.id]"
              :busy="!!busy[task.id]"
              @check="check(task)"
              @pause="(paused) => pause(task, paused)"
              @remove="remove(task)"
              @save="(patch) => save(task, patch)"
              @highlight="highlight(task)"
              @relocate="relocate(task)"
              @grant="grant(task)"
              @adopt="adopt(task)"
            />
          </ul>
        </section>
        <p class="watch-total">{{ total }} 个，最多 {{ WATCH_MAX_TASKS }} 个 · 页面关着时按每条的设置在后台开一下再关，或者跳过</p>
        <p v-if="elsewhere.length" class="watch-total" data-testid="watch-elsewhere-note">另有 {{ elsewhere.length }} 个是另一台浏览器上建的，这台浏览器没在看；点「也在这台浏览器上观察」接手。</p>
        <p v-if="!connected && omemActive" class="watch-total">没连上 omem 时变化先存在扩展里，每条只留最新一次。</p>
      </template>
    </div>
  </div>
</template>

<style>
/* 「观察」页（设计稿 side-watch）：一张卡一条；暂停的变灰；失效的虚线框 */
.watch-group {
  display: grid;
  gap: 6px;
  min-width: 0;
}
.watch-list {
  display: grid;
  gap: 8px;
  min-width: 0;
  margin: 0;
  padding: 0;
  list-style: none;
}
.watch-card {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 6px;
  min-width: 0;
  padding: 10px 10px 9px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--panel);
  transition: box-shadow 0.2s;
}
.watch-card.is-focused {
  box-shadow: 0 0 0 2px var(--accent);
}
.watch-card.is-paused .watch-cond,
.watch-card.is-paused .watch-sub {
  color: var(--muted);
}
.watch-card.is-invalid {
  border: 1.5px dashed var(--line-strong);
  background: transparent;
}
.watch-top {
  display: flex;
  gap: 8px;
  align-items: flex-start;
  min-width: 0;
}
.watch-dot {
  flex: none;
  margin-top: 6px;
}
.watch-warn {
  flex: none;
  margin-top: 2px;
  color: var(--warn);
}
.watch-cond {
  display: -webkit-box;
  flex: 1;
  min-width: 0;
  overflow: hidden;
  font-weight: 600;
  line-height: 1.45;
  overflow-wrap: anywhere;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 3;
}
.watch-actions {
  display: inline-flex;
  flex: none;
  gap: 2px;
  align-items: center;
}
.watch-sub {
  display: flex;
  flex-wrap: wrap;
  gap: 2px 10px;
  min-width: 0;
  margin: -2px 0 0 15px;
  overflow: hidden;
  color: var(--muted);
  font-size: 12px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.watch-card.is-invalid .watch-sub {
  margin-left: 22px;
  white-space: normal;
}
.watch-bad {
  color: var(--warn);
}
.watch-host {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}
.watch-state {
  margin: 0 0 0 15px;
  font-size: 12px;
}
.watch-state.is-warn {
  color: var(--warn);
}
.watch-state.is-default {
  color: var(--muted);
}
.watch-change {
  display: grid;
  gap: 4px;
  min-width: 0;
  padding: 7px 9px;
  border-radius: 8px;
  background: var(--sunken);
  font-size: 12px;
}
.watch-change-head {
  display: flex;
  gap: 8px;
  align-items: baseline;
  min-width: 0;
  padding: 0;
  color: var(--ink);
  font: inherit;
  text-align: left;
  border: 0;
  background: none;
  cursor: pointer;
}
.watch-change-head > b {
  flex: none;
}
.watch-change-head.is-static {
  margin: 0;
  cursor: default;
}
/* omem 后来怎么处理的：一行放不下就省略，整句在展开后的“omem 的判断”和悬停里 */
.watch-verdict {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  color: var(--ink-2);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.watch-verdict.is-ok {
  color: var(--ok);
}
.watch-verdict.is-warn {
  color: var(--warn);
}
.watch-verdict.is-danger {
  color: var(--danger);
}
.watch-verdict.is-muted {
  color: var(--muted);
}
.watch-reason {
  margin: 0;
  color: var(--ink-2);
  overflow-wrap: anywhere;
}
.watch-elsewhere {
  flex: none;
  padding: 1px 6px;
  border: 1px solid var(--line);
  border-radius: 999px;
  color: var(--muted);
  font-size: 11px;
  line-height: 16px;
  white-space: nowrap;
}
.watch-change-more {
  flex: none;
  margin-left: auto;
  color: var(--accent);
  white-space: nowrap;
}
.watch-change-line {
  min-width: 0;
  margin: 0;
  overflow-wrap: anywhere;
  color: var(--ink-2);
}
.watch-change-line del {
  color: var(--danger);
}
.watch-change-line ins {
  color: var(--ok);
  text-decoration: none;
}
.watch-hint {
  margin: 0;
  color: var(--muted);
  font-size: 11px;
}
.watch-foot {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 10px;
  align-items: center;
  min-width: 0;
  color: var(--muted);
  font-size: 12px;
}
.watch-seen {
  min-width: 0;
}
.watch-result {
  color: var(--ink-2);
}
.watch-links {
  display: inline-flex;
  flex-wrap: wrap;
  gap: 4px 10px;
  align-items: center;
  margin-left: auto;
}
.watch-row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 10px;
  align-items: center;
  min-width: 0;
}
.watch-row.is-end {
  justify-content: flex-end;
}
.watch-edit {
  display: grid;
  gap: 8px;
  min-width: 0;
  padding: 8px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--bg);
}
.watch-field {
  display: grid;
  gap: 3px;
  min-width: 0;
  font-size: 12px;
}
.watch-field > span {
  color: var(--ink-2);
  font-weight: 550;
}
.watch-field .ui-textarea {
  width: 100%;
}
.watch-minutes {
  width: 72px;
}
.watch-error {
  margin: 0;
  color: var(--danger);
  font-size: 12px;
}
.watch-total {
  margin: 0;
  color: var(--muted);
  font-size: 12px;
  text-align: center;
}
.watch-empty .ui-empty-art {
  color: var(--accent);
}
</style>
