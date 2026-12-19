<script setup lang="ts">
import { computed } from "vue";
import { OPAQUE } from "../../shared/diagnostics/diagnostic-network";
import { isFailedRequest } from "../../shared/diagnostics/diagnostic-data";
import {
  type DiagnosticEntry,
  errorLabel,
  formatDuration,
  isWriteMethod,
  requestPath,
  shortLocation,
  snippetWindow,
  splitStack
} from "../../shared/diagnostics/diagnostic-view";
import UiButton from "../../shared/ui/controls/UiButton.vue";
import UiCode from "../../shared/ui/UiCode.vue";

// 「诊断」页的一条（设计稿 side-diag）：第一行种类、位置和时间、次数、×；第二行是信息或请求路径，点了展开
// 调用栈和出错处前后几行（报错），或完整地址和类型（请求）。当前页和“上一页的”两组共用这一个组件。
const props = defineProps<{ entry: DiagnosticEntry; open: boolean; pageUrl: string }>();
const emit = defineEmits<{ toggle: []; remove: []; only: [] }>();

const tone = computed(() => (props.entry.request ? "is-request" : props.entry.error?.type === "console.warn" ? "is-warn" : "is-error"));
const label = computed(() => (props.entry.error ? errorLabel(props.entry.error) : null));
/** 请求的地址相对“它发生时的那一页”写，上一页的请求也不会写成别的站点 */
const requestBase = computed(() => props.entry.request?.page || props.pageUrl);

/** 调用栈：自己的代码最多列 6 层，地址里和页面同源的部分去掉（窄的侧边栏里只看得见路径），其余折成一行。 */
const stack = computed(() => {
  const { own, lib } = splitStack(props.entry.error?.stack);
  let origin = "";
  try {
    origin = new URL(props.pageUrl).origin;
  } catch {
    origin = "";
  }
  const first = own.slice(0, 6).map((frame) => (origin ? frame.split(origin).join("") : frame));
  return { own: first, more: own.length - first.length + lib.length };
});
const snippet = computed(() => snippetWindow(props.entry.error?.snippet));

const sections = computed(() => {
  const request = props.entry.request;
  if (!props.open || !request) return [];
  const headers = (values?: Record<string, string>) => Object.entries(values ?? {}).map(([k, v]) => k + ": " + v).join("\n");
  const sections = [];
  for (const [label, value] of [
    ["响应体", request.responseBody], ["响应头", headers(request.responseHeaders)],
    ["请求头", headers(request.requestHeaders)], ["请求体", request.requestBody]
  ] as const) {
    if (!value) continue;
    let code = value === OPAQUE ? "无法按 JSON 或表单遮盖敏感字段，未保存原文。" : value;
    let json = false;
    if (label.endsWith("体")) {
      try { code = JSON.stringify(JSON.parse(value), null, 2); json = true; } catch { /* 表单或已遮盖的内容 */ }
    }
    sections.push({ label, code, json });
  }
  return sections;
});

function time(value: number): string {
  return new Date(value).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
}
</script>

<template>
  <li class="diag-item" :class="[tone, { 'is-open': open }]" data-testid="diag-item">
    <div class="diag-top">
      <template v-if="entry.request">
        <span class="ui-method" :class="{ 'is-write': isWriteMethod(entry.request.method), 'is-delete': entry.request.method === 'DELETE' }">{{ entry.request.method }}</span>
        <span class="ui-status" :class="isFailedRequest(entry.request) ? 'is-bad' : 'is-ok'">{{ entry.request.status ?? "失败" }}</span>
        <span class="diag-where">{{ [formatDuration(entry.request.durationMs), time(entry.at)].filter(Boolean).join(" · ") }}</span>
      </template>
      <template v-else-if="label">
        <span class="diag-kind">{{ label.kind }}</span>
        <span class="diag-where">{{ [shortLocation(entry.error!), time(entry.at)].filter(Boolean).join(" · ") }}</span>
        <span v-if="entry.times > 1" class="diag-times" :aria-label="`出现了 ${entry.times} 次`">×{{ entry.times }}</span>
      </template>
      <UiButton class="diag-x" size="xs" variant="ghost" icon="x" label="去掉这条" data-testid="diag-remove" @click="emit('remove')" />
    </div>
    <button class="diag-msg" :class="{ 'is-mono': !!entry.request }" type="button" :aria-expanded="open" data-testid="diag-toggle" @click="emit('toggle')">
      {{ entry.request ? requestPath(entry.request.url, requestBase) : label?.message }}
    </button>
    <template v-if="open">
      <div v-if="entry.request" class="diag-detail">
        <span>{{ entry.request.url }}</span>
        <span class="ui-muted">{{ [entry.request.type, entry.request.error].filter(Boolean).join(" · ") }}</span>
        <span v-if="entry.request.page" class="ui-muted">发生时在 {{ entry.request.page }}</span>
        <UiButton size="xs" data-testid="diag-only" @click="emit('only')">只分析这条请求</UiButton>
        <p v-if="entry.request.detailsOmitted" class="ui-hint">部分详情超过长度限制，已省略。</p>
        <p v-else-if="!entry.request.responseBody" class="ui-hint">没有可用的响应体。</p>
        <details v-for="section in sections" :key="section.label" :open="section.label === '响应体'">
          <summary>{{ section.label }}</summary>
          <UiCode wrap :code="section.code" :label="section.label" :lang="section.json ? 'json' : 'text'" />
        </details>
      </div>
      <template v-else-if="entry.error">
        <div v-if="stack.own.length || stack.more" class="diag-stack" data-testid="diag-stack">
          <span v-for="(frame, index) in stack.own" :key="index" :title="frame">{{ frame }}</span>
          <span v-if="stack.more" class="is-lib">… 还有 {{ stack.more }} 层，都在依赖库里</span>
        </div>
        <UiCode v-if="snippet" :code="snippet.code" :start="snippet.start" :mark="[snippet.mark]" lines label="出错处的代码" data-testid="diag-snippet" />
        <p v-if="!stack.own.length && !entry.error.snippet" class="ui-muted diag-none">浏览器没有给出调用栈和代码位置。</p>
      </template>
    </template>
  </li>
</template>
