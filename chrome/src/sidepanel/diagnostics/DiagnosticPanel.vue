<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { buildDiagnosticClip } from "../../shared/diagnostics/diagnostic-clip";
import { type DiagnosticFilter, filterCounts, forAnalysis, isPreviousPage, matchesFilter, requestPath } from "../../shared/diagnostics/diagnostic-view";
import UiButton from "../../shared/ui/controls/UiButton.vue";
import UiCheckbox from "../../shared/ui/controls/UiCheckbox.vue";
import UiEmpty from "../../shared/ui/feedback/UiEmpty.vue";
import UiInput from "../../shared/ui/controls/UiInput.vue";
import UiNotice from "../../shared/ui/feedback/UiNotice.vue";
import UiSegmented from "../../shared/ui/controls/UiSegmented.vue";
import UiSkeleton from "../../shared/ui/feedback/UiSkeleton.vue";
import UiTextarea from "../../shared/ui/controls/UiTextarea.vue";
import type { PageStatus } from "../pages";
import DiagnosticItem from "./DiagnosticItem.vue";
import SendResult from "../SendResult.vue";
import { type SendMode, useClipSend } from "../pick/use-clip-send";
import type { DemoContext } from "../use-demo";
import { useDiagnostic } from "./use-diagnostic";
import type { OmemContext } from "../use-omem";

// 侧边栏的「诊断」页（设计稿 side-diag，方案 docs/v2/adapters/browser-extension.md 第一节）：
// 当前标签页的报错和网络请求，按时间倒序；同一处报错合成一条带 ×N；点开看调用栈和出错处前后几行；
// 不想带上的可以去掉、可以撤销；底部写一句话（可以不写），「问 omem」「存为材料」，演示中「记进演示」。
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

/** 一屏先列二十条，更早的折起来。 */
const FIRST = 20;
const filter = ref<DiagnosticFilter>("all");
const showAll = ref(false);
const openKey = ref<string | null>(null);
const text = ref("");
const withScreenshot = ref(true);
const withDetails = ref(true);
const search = ref("");
const only = ref<string | null>(null);
const selected = computed(() => entries.value.find(row => row.key === only.value)?.request);

// 导航角标只算报错和失败请求，正常响应不亮红标。
watch(
  () => diag.total.value,
  (count) => emit("status", { count, tone: "danger" }),
  { immediate: true }
);
// 换了一页：收起展开的、筛选回到全部
watch(
  () => [target.value?.id, target.value?.url] as const,
  (next, last) => {
    if (next[0] === last[0] && next[1] === last[1]) return;
    search.value = "";
    // 换页时不自动扩大已选的发送范围。找不到原请求时，须重新选一条或点“恢复全部”。
    openKey.value = null;
    showAll.value = false;
    showPrevious.value = false;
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
/** 搜索只影响列表。发送范围由“去掉”和“只分析这条请求”决定。 */
const inFilter = computed(() => {
  const query = filter.value === "requests" ? search.value.trim().toLowerCase() : "";
  return entries.value.filter(entry => {
    if (!matchesFilter(entry, filter.value)) return false;
    const r = entry.request;
    return !query || !!r && [r.url, r.method, r.status, r.error].join(" ").toLowerCase().includes(query);
  });
});
const filtered = computed(() => inFilter.value.filter((entry) => !isPreviousPage(entry, target.value?.url ?? "")));
const previous = computed(() => inFilter.value.filter((entry) => isPreviousPage(entry, target.value?.url ?? "")));
const showPrevious = ref(false);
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
/** 没授权的站点收不到接口请求，报错缓冲是打开诊断时现注入的。 */
const needsGrant = computed(() => !!summary.value && !summary.value.siteGranted);
/** console 没开采集时在列表下面（或 console 分段里）给开关 */
const showConsoleSwitch = computed(() => !consoleOn.value && loaded.value && !notWeb.value && (filter.value === "console" || filter.value === "all"));

function toggle(key: string): void {
  openKey.value = openKey.value === key ? null : key;
}

const canSend = computed(() => omemStatus.value.state === "ok" && (!!omemSpace.value || !!demoCurrent.value) && !!target.value && loaded.value && !listError.value && (!only.value || !!selected.value) && sendState.value?.phase !== "sending");
const sendHint = computed(() => {
  if (!omemActive.value) return "先连接 omem";
  if (omemStatus.value.state === "error") return omemStatus.value.message;
  if (omemStatus.value.state !== "ok") return "正在连接 omem";
  if (!omemSpace.value && !demoCurrent.value) return "这个账号没有可以写入的空间";
  if (!target.value) return "先切到要诊断的网页";
  return "";
});

/** 发送：重新取快照（含截图），剔掉去掉的条目，按去向组装（shared/diagnostics/diagnostic-clip.ts）。 */
function send(mode: SendMode): void {
  const key = only.value;
  const details = withDetails.value;
  const question = text.value;
  void sender.send(mode, async ({ mode: apiMode, space, demo }) => {
    const snapshot = await diag.snapshotForSend(withScreenshot.value);
    const diagnostic = forAnalysis(snapshot.diagnostic, key, details);
    return buildDiagnosticClip({ ...snapshot, diagnostic }, { mode: apiMode, space, text: question, demo });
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
        授权 {{ host }} 并刷新网页后，扩展才能记录接口请求和响应。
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
        <UiInput v-if="filter === 'requests'" v-model="search" type="search" size="sm" placeholder="按地址、方法或状态码查找" aria-label="查找请求" data-testid="diag-search" />

        <ul class="diag-list" aria-label="报错和网络请求">
          <DiagnosticItem
            v-for="entry in shown"
            :key="entry.key"
            :entry="entry"
            :open="openKey === entry.key"
            :page-url="target?.url ?? ''"
            @toggle="toggle(entry.key)"
            @only="only = entry.key"
            @remove="diag.remove(entry.key)"
          />
        </ul>
        <UiButton v-if="hidden > 0" size="sm" variant="ghost" block data-testid="diag-more" @click="showAll = true">还有 {{ hidden }} 条更早的 · 展开</UiButton>
        <p v-if="!filtered.length && !previous.length" class="ui-muted diag-none">{{ filter === "requests" && search.trim() ? "没有匹配的请求。" : "这一类没有条目。" }}</p>
        <section v-if="previous.length" class="diag-previous" data-testid="diag-previous">
          <UiButton size="sm" variant="ghost" block :aria-expanded="showPrevious" data-testid="diag-previous-toggle" @click="showPrevious = !showPrevious">
            上一页的 {{ previous.length }} 条请求 · {{ showPrevious ? "收起" : "展开" }}
          </UiButton>
          <ul v-if="showPrevious" class="diag-list" aria-label="上一页的请求">
            <DiagnosticItem
              v-for="entry in previous"
              :key="entry.key"
              :entry="entry"
              :open="openKey === entry.key"
              :page-url="target?.url ?? ''"
              @toggle="toggle(entry.key)"
              @only="only = entry.key"
              @remove="diag.remove(entry.key)"
            />
          </ul>
        </section>
        <p v-if="removed.length" class="diag-undo" role="status" data-testid="diag-undo">
          去掉了 {{ removed.length }} 条，发送时不带上 ·
          <button class="ui-link" type="button" @click="diag.undo()">撤销</button>
        </p>
      </template>
      <UiEmpty v-else icon="check" class="diag-empty" title="还没有请求或报错">
        在网页上操作一次，这里会列出最近的 fetch、XHR 和失败请求。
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
      <div v-if="only" class="side-ph diag-scope">
        <span class="ui-grow">{{ selected ? "只发 " + selected.method + " " + requestPath(selected.url, target?.url ?? "") : "选中的请求已不在列表中" }}</span>
        <UiButton size="xs" variant="ghost" @click="only = null">恢复全部</UiButton>
      </div>
      <div v-if="counts.requests || only" class="diag-sharing">
        <UiCheckbox v-model="withDetails" size="sm" data-testid="diag-details">带上请求头、响应头和正文</UiCheckbox>
        <span class="ui-muted">{{ only ? (selected ? "1 条请求" : "") : "全部 " + counts.requests + " 条请求" }}</span>
      </div>
      <UiTextarea v-model="text" :rows="2" placeholder="想查什么？例如，哪个接口返回了空列表？" aria-label="说明" data-testid="diag-text" />
      <SendResult v-if="sendState" :state="sendState" @clear="clearAfterSend" />
      <p v-if="sendHint" class="send-hint">{{ sendHint }}</p>
      <div class="composer-actions">
        <UiCheckbox v-model="withScreenshot" size="sm" data-testid="diag-screenshot">带上截图</UiCheckbox>
        <span class="ui-grow" />
        <UiButton v-if="demoCurrent" size="sm" variant="primary" :disabled="!canSend" data-testid="diag-demo" title="记进这次演示，结束时交给助手整理" @click="send('demo')">记进演示</UiButton>
        <template v-else>
          <UiButton size="sm" :disabled="!canSend" data-testid="diag-save-source" title="存成 omem 的一篇笔记材料，截图一起存" @click="send('source')">存为材料</UiButton>
          <UiButton size="sm" variant="primary" :disabled="!canSend" data-testid="diag-ask" title="把诊断记录发到 omem 的问答" @click="send('ask')">问 omem</UiButton>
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
  gap: 6px;
  min-width: 0;
  font-family: var(--mono);
  font-size: 11.5px;
  overflow-wrap: anywhere;
}
.diag-detail details {
  min-width: 0;
  font-family: var(--sans);
}
.diag-detail summary {
  cursor: pointer;
  padding: 3px 0;
  font-weight: 600;
}
.diag-detail .ui-code {
  max-height: 280px;
  overflow-y: auto;
}
.diag-sharing {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 4px;
  font-size: 12px;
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
