<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { buildDiagnosticClip } from "../shared/diagnostic-clip";
import {
  type DiagnosticEntry,
  type DiagnosticFilter,
  errorLabel,
  filterCounts,
  formatDuration,
  isWriteMethod,
  matchesFilter,
  requestPath,
  shortLocation,
  snippetWindow,
  splitStack
} from "../shared/diagnostic-view";
import UiButton from "../shared/ui/UiButton.vue";
import UiCheckbox from "../shared/ui/UiCheckbox.vue";
import UiCode from "../shared/ui/UiCode.vue";
import UiEmpty from "../shared/ui/UiEmpty.vue";
import UiIcon from "../shared/ui/UiIcon.vue";
import UiNotice from "../shared/ui/UiNotice.vue";
import UiSegmented from "../shared/ui/UiSegmented.vue";
import UiSkeleton from "../shared/ui/UiSkeleton.vue";
import UiTextarea from "../shared/ui/UiTextarea.vue";
import type { PageStatus } from "./pages";
import SendResult from "./SendResult.vue";
import { type SendMode, useClipSend } from "./use-clip-send";
import type { DemoContext } from "./use-demo";
import { useDiagnostic } from "./use-diagnostic";
import type { OmemContext } from "./use-omem";

// 侧边栏的「诊断」页（设计稿 side-diag，方案 docs/v2/browser-extension.md 第一节）：
// 当前标签页攒下的报错和失败请求，按时间倒序；同一处报错合成一条带 ×N；点开看调用栈和出错处前后几行；
// 不想带上的可以去掉、可以撤销；底部写一句话（可以不写），「问 omem」「存为原件」，演示中「记进演示」。
// 数据和跟着标签页走在 use-diagnostic.ts，发送和发送后的显示和「选择」页共用（use-clip-send.ts）。

const props = defineProps<{ omem: OmemContext; demo: DemoContext }>();
const emit = defineEmits<{ status: [status: PageStatus] }>();
const { status: omemStatus, active: omemActive, space: omemSpace } = props.omem;
const demoCurrent = props.demo.current;

const root = ref<HTMLElement>();
const diag = useDiagnostic(root);
const { target, notWeb, summary, entries, listError, loaded, loading, removed, consoleOn } = diag;
const sender = useClipSend(props.omem, props.demo);
const sendState = sender.state;

/** 一屏先列这么多条，更早的折起来（最多一百来条：报错 20、console 50、请求 30） */
const FIRST = 20;
const filter = ref<DiagnosticFilter>("all");
const showAll = ref(false);
const openKey = ref<string | null>(null);
const text = ref("");
const withScreenshot = ref(true);

// 导航角标：这一页攒了几条（红色）；0 条时不显示
watch(
  () => diag.total.value,
  (count) => emit("status", { count, tone: "danger" }),
  { immediate: true }
);
// 换了一页：收起展开的、筛选回到全部
watch(
  () => target.value?.id,
  () => {
    openKey.value = null;
    showAll.value = false;
    filter.value = "all";
  }
);

const counts = computed(() => filterCounts(entries.value));
const filterOptions = computed(() => [
  { value: "all" as const, label: `全部 ${counts.value.all}` },
  { value: "errors" as const, label: `报错 ${counts.value.errors}` },
  { value: "requests" as const, label: `请求 ${counts.value.requests}` },
  { value: "console" as const, label: `console ${counts.value.console}` }
]);
const filtered = computed(() => entries.value.filter((entry) => matchesFilter(entry, filter.value)));
const shown = computed(() => (showAll.value ? filtered.value : filtered.value.slice(0, FIRST)));
const hidden = computed(() => filtered.value.length - shown.value.length);
const hasAny = computed(() => entries.value.length > 0 || removed.value.length > 0);
const host = computed(() => {
  try {
    return target.value ? new URL(target.value.url).hostname : "";
  } catch {
    return "";
  }
});
/** 没授权的站点：失败请求收不到，报错缓冲是打开诊断时现注入的，只记得到之后的 */
const needsGrant = computed(() => !!summary.value && !summary.value.siteGranted);
/** console 没开采集时在列表下面（或 console 分段里）给开关 */
const showConsoleSwitch = computed(() => !consoleOn.value && loaded.value && !notWeb.value && (filter.value === "console" || filter.value === "all"));

function toggle(key: string): void {
  openKey.value = openKey.value === key ? null : key;
}

function time(value: number): string {
  return new Date(value).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
}

function tone(entry: DiagnosticEntry): string {
  if (entry.request) return "is-request";
  return entry.error?.type === "console.warn" ? "is-warn" : "is-error";
}

/** 调用栈：自己的代码最多列 6 层，地址里和页面同源的部分去掉（窄的侧边栏里只看得见路径），其余折成一行。 */
function stackOf(entry: DiagnosticEntry): { own: string[]; more: number } {
  const { own, lib } = splitStack(entry.error?.stack);
  let origin = "";
  try {
    origin = target.value ? new URL(target.value.url).origin : "";
  } catch {
    origin = "";
  }
  const first = own.slice(0, 6).map((frame) => (origin ? frame.split(origin).join("") : frame));
  return { own: first, more: own.length - first.length + lib.length };
}

const canSend = computed(() => omemStatus.value.state === "ok" && (!!omemSpace.value || !!demoCurrent.value) && !!target.value && sendState.value?.phase !== "sending");
const sendHint = computed(() => {
  if (!omemActive.value) return "先连接 omem";
  if (omemStatus.value.state === "error") return omemStatus.value.message;
  if (omemStatus.value.state !== "ok") return "正在连接 omem";
  if (!omemSpace.value && !demoCurrent.value) return "这个账号没有可以写入的空间";
  if (!target.value) return "先切到要诊断的网页";
  return "";
});

/** 发送：重新取快照（含截图），剔掉去掉的条目，按去向组装（shared/diagnostic-clip.ts）。 */
function send(mode: SendMode): void {
  void sender.send(mode, async ({ mode: apiMode, space, demo }) => {
    const snapshot = await diag.snapshotForSend(withScreenshot.value);
    return buildDiagnosticClip(snapshot, { mode: apiMode, space, text: text.value, demo });
  });
}

function clearAfterSend(): void {
  text.value = "";
  sender.clear();
}
</script>

<template>
  <div ref="root" class="side-body diag" data-testid="diag-page">
    <div class="side-scroll">
      <UiNotice v-if="needsGrant" tone="warn" class="side-notice" data-testid="diag-grant">
        {{ host }} 没授权给扩展：收不到失败的请求，报错只能记到你打开诊断以后的。
        <template #actions>
          <UiButton size="xs" @click="diag.grantSite()">授权这个站点</UiButton>
        </template>
      </UiNotice>

      <UiEmpty v-if="notWeb" icon="diag" title="这一页不是网页">诊断只看 http 和 https 的网页。切到要看的网页，这里会跟着换。</UiEmpty>
      <UiSkeleton v-else-if="!loaded" kind="row" :count="3" label="正在读这一页的报错" />
      <UiEmpty v-else-if="listError && !hasAny" icon="warn" :title="needsGrant ? '还读不到这一页的报错' : '读不到这一页的报错'">
        {{ needsGrant ? "点一下工具栏上的 omem 图标，扩展就能读这一页；授权这个站点以后一直记。" : listError }}
        <template #actions>
          <UiButton size="sm" :busy="loading" @click="diag.refreshNow()">再取一次</UiButton>
        </template>
      </UiEmpty>
      <template v-else-if="hasAny">
        <div class="side-ph">
          <h2>这一页攒下的</h2>
          <span class="ui-grow">{{ summary?.late ? "从打开诊断起" : `${counts.all} 条` }}</span>
          <UiButton size="xs" variant="ghost" icon="refresh" label="重新取一次" :busy="loading" data-testid="diag-refresh" @click="diag.refreshNow()" />
        </div>
        <UiSegmented v-model="filter" :options="filterOptions" aria-label="按种类筛" size="xs" block data-testid="diag-filter" />

        <ul class="diag-list" aria-label="报错和失败的请求">
          <li v-for="entry in shown" :key="entry.key" class="diag-item" :class="[tone(entry), { 'is-open': openKey === entry.key }]" data-testid="diag-item">
            <div class="diag-top">
              <template v-if="entry.request">
                <span class="ui-method" :class="{ 'is-write': isWriteMethod(entry.request.method), 'is-delete': entry.request.method === 'DELETE' }">{{ entry.request.method }}</span>
                <span class="ui-status is-bad">{{ entry.request.status ?? entry.request.error ?? "失败" }}</span>
                <span class="diag-where">{{ [formatDuration(entry.request.durationMs), time(entry.at)].filter(Boolean).join(" · ") }}</span>
              </template>
              <template v-else-if="entry.error">
                <span class="diag-kind">{{ errorLabel(entry.error).kind }}</span>
                <span class="diag-where">{{ [shortLocation(entry.error), time(entry.at)].filter(Boolean).join(" · ") }}</span>
                <span v-if="entry.times > 1" class="diag-times" :aria-label="`出现了 ${entry.times} 次`">×{{ entry.times }}</span>
              </template>
              <UiButton class="diag-x" size="xs" variant="ghost" icon="x" label="去掉这条" data-testid="diag-remove" @click="diag.remove(entry.key)" />
            </div>
            <button class="diag-msg" :class="{ 'is-mono': !!entry.request }" type="button" :aria-expanded="openKey === entry.key" data-testid="diag-toggle" @click="toggle(entry.key)">
              {{ entry.request ? requestPath(entry.request.url, target?.url ?? "") : errorLabel(entry.error!).message }}
            </button>
            <template v-if="openKey === entry.key">
              <div v-if="entry.request" class="diag-detail">
                <span>{{ entry.request.url }}</span>
                <span class="ui-muted">{{ [entry.request.type, entry.request.error].filter(Boolean).join(" · ") }}</span>
              </div>
              <template v-else-if="entry.error">
                <div v-if="stackOf(entry).own.length || stackOf(entry).more" class="diag-stack" data-testid="diag-stack">
                  <span v-for="(frame, index) in stackOf(entry).own" :key="index" :title="frame">{{ frame }}</span>
                  <span v-if="stackOf(entry).more" class="is-lib">… 还有 {{ stackOf(entry).more }} 层，都在依赖库里</span>
                </div>
                <UiCode
                  v-if="snippetWindow(entry.error.snippet)"
                  :code="snippetWindow(entry.error.snippet)!.code"
                  :start="snippetWindow(entry.error.snippet)!.start"
                  :mark="[snippetWindow(entry.error.snippet)!.mark]"
                  lines
                  label="出错处的代码"
                  data-testid="diag-snippet"
                />
                <p v-if="!stackOf(entry).own.length && !entry.error.snippet" class="ui-muted diag-none">浏览器没有给出调用栈和代码位置。</p>
              </template>
            </template>
          </li>
        </ul>
        <UiButton v-if="hidden > 0" size="sm" variant="ghost" block data-testid="diag-more" @click="showAll = true">还有 {{ hidden }} 条更早的 · 展开</UiButton>
        <p v-if="!filtered.length" class="ui-muted diag-none">这一类没有条目。</p>
        <p v-if="removed.length" class="diag-undo" role="status" data-testid="diag-undo">
          去掉了 {{ removed.length }} 条，发送时不带上 ·
          <button class="ui-link" type="button" @click="diag.undo()">撤销</button>
        </p>
      </template>
      <UiEmpty v-else icon="check" class="diag-empty" title="这一页还没有报错">
        报错和失败的请求会攒在这里，不用开 DevTools。出了错再回来看，或点这里手动取一次。
        <template #actions>
          <UiButton size="sm" :busy="loading" data-testid="diag-refresh" @click="diag.refreshNow()">再取一次</UiButton>
        </template>
      </UiEmpty>

      <div v-if="showConsoleSwitch" class="diag-console" data-testid="diag-console">
        <UiCheckbox :model-value="consoleOn" switch size="sm" @change="diag.setConsole">也记下 console.warn 和 console.error</UiCheckbox>
        <p class="ui-hint">开了以后，DevTools 的 Console 里这些消息的来源行会显示成扩展脚本。</p>
      </div>
    </div>

    <footer class="side-foot diag-foot">
      <UiTextarea v-model="text" :rows="2" placeholder="说说你刚才在做什么，例如：点批量通过以后抽屉白屏（可以不写）" aria-label="说明" data-testid="diag-text" />
      <SendResult v-if="sendState" :state="sendState" @clear="clearAfterSend" />
      <p v-if="sendHint" class="send-hint">{{ sendHint }}</p>
      <div class="composer-actions">
        <UiCheckbox v-model="withScreenshot" size="sm" data-testid="diag-screenshot">带上截图</UiCheckbox>
        <span class="ui-grow" />
        <UiButton v-if="demoCurrent" size="sm" variant="primary" :disabled="!canSend" data-testid="diag-demo" title="记进这次演示（报错、失败请求和截图一起），演示结束时交给助手整理" @click="send('demo')">记进演示</UiButton>
        <template v-else>
          <UiButton size="sm" :disabled="!canSend" data-testid="diag-save-source" title="存成 omem 的一篇笔记原件，截图一起存" @click="send('source')">存为原件</UiButton>
          <UiButton size="sm" variant="primary" :disabled="!canSend" data-testid="diag-ask" title="连同报错和失败请求发到 omem 的问答" @click="send('ask')">问 omem</UiButton>
        </template>
      </div>
    </footer>
  </div>
</template>

<style>
/* 「诊断」页（设计稿 side-diag）：一条两行，左边一道色条（报错红、警告暖、请求灰），展开看调用栈和代码 */
.diag-list {
  display: grid;
  gap: 6px;
  min-width: 0;
  margin: 0;
  padding: 0;
  list-style: none;
}
.diag-item {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 3px;
  min-width: 0;
  padding: 5px 6px 7px 10px;
  border-left: 3px solid var(--danger);
  border-radius: 0 8px 8px 0;
  background: var(--panel);
}
.diag-item.is-warn {
  border-left-color: var(--warn);
}
.diag-item.is-request {
  border-left-color: var(--line-strong);
}
.diag-top {
  display: flex;
  gap: 6px;
  align-items: center;
  min-width: 0;
}
.diag-kind {
  flex: none;
  max-width: 50%;
  overflow: hidden;
  color: var(--danger);
  font-family: var(--mono);
  font-size: 10.5px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.is-warn .diag-kind {
  color: var(--warn);
}
.diag-where {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  color: var(--muted);
  font-family: var(--mono);
  font-size: 11px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.diag-times {
  flex: none;
  color: var(--muted);
  font-size: 11px;
}
.diag-x {
  opacity: 0.6;
}
.diag-x:hover,
.diag-x:focus-visible {
  opacity: 1;
}
.diag-msg {
  display: block;
  width: 100%;
  min-width: 0;
  padding: 0;
  overflow: hidden;
  color: var(--ink);
  font: inherit;
  font-weight: 550;
  text-align: left;
  text-overflow: ellipsis;
  white-space: nowrap;
  border: 0;
  background: none;
  cursor: pointer;
}
.diag-msg.is-mono {
  font-family: var(--mono);
  font-size: 12px;
  font-weight: 500;
}
.diag-msg:focus-visible {
  outline-offset: 1px;
}
.diag-item.is-open .diag-msg {
  overflow-wrap: anywhere;
  white-space: normal;
}
.diag-stack {
  display: grid;
  gap: 1px;
  min-width: 0;
  padding: 6px 8px;
  color: var(--ink);
  font-family: var(--mono);
  font-size: 11px;
  border-radius: 6px;
  background: var(--sunken);
}
.diag-stack span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.diag-stack .is-lib {
  color: var(--muted);
}
.diag-detail {
  display: grid;
  gap: 2px;
  min-width: 0;
  font-family: var(--mono);
  font-size: 11.5px;
  overflow-wrap: anywhere;
}
.diag-none {
  font-size: 12px;
}
.diag-undo {
  color: var(--muted);
  font-size: 12px;
  text-align: center;
}
.diag-empty .ui-empty-art {
  color: var(--ok);
  background: var(--ok-soft);
}
.diag-console {
  display: grid;
  gap: 2px;
  padding: 8px 10px;
  border: 1px dashed var(--line-strong);
  border-radius: 8px;
}
.diag-foot .ui-textarea {
  width: 100%;
  resize: vertical;
}
.diag-foot .send-hint {
  margin: 0;
}
</style>
