<script setup lang="ts">
import { computed } from "vue";
import type { MockInterface, MockJson } from "../../../shared/mock/mock-set";
import { fromLabel } from "../../../shared/mock/panel/mock-view";
import UiButton from "../../../shared/ui/controls/UiButton.vue";
import UiInput from "../../../shared/ui/controls/UiInput.vue";
import UiSelect from "../../../shared/ui/controls/UiSelect.vue";
import type { MockEditor } from "../../use-mock-editor";
import MockPairs from "./MockPairs.vue";

// “怎么认这个接口”（变体列表顶上那一块，点齿轮展开编辑）：方法、路径模式（:id 匹配一段）、主机、
// 查询参数（键值都要对上）、请求体字段（JSONPath 取出来和给的值比）、GraphQL 操作名。
// 收起时一行写清楚：GET /api/refunds · 查询参数任意。

const props = defineProps<{ editor: MockEditor; api: MockInterface; open: boolean }>();
defineEmits<{ close: [] }>();
const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];

const summary = computed(() => {
  const match = props.api.match;
  const parts = [`${match.method} ${match.path}`];
  parts.push(match.query && Object.keys(match.query).length ? "查询 " + Object.entries(match.query).map(([key, value]) => `${key}=${value}`).join("&") : "查询参数任意");
  if (match.host) parts.push(`只认 ${match.host}`);
  if (match.body?.length) parts.push(`请求体 ${match.body.map((item) => item.jsonPath).join("、")}`);
  if (match.operationName) parts.push(`操作 ${match.operationName}`);
  return parts.join(" · ");
});

function update(change: (match: MockInterface["match"]) => void): void {
  props.editor.edit(() => change(props.api.match));
}
function setText(key: "path" | "host" | "operationName", value: string): void {
  update((match) => {
    if (key === "path") match.path = value;
    else if (value.trim()) match[key] = value.trim();
    else delete match[key];
  });
}
/** 请求体字段：一行“JSONPath = JSON 值”，值不是合法 JSON 时按字符串比 */
const bodyRows = computed<Record<string, string>>(() => Object.fromEntries((props.api.match.body ?? []).map((item) => [item.jsonPath, JSON.stringify(item.equals)])));
function setBody(value: Record<string, string> | undefined): void {
  update((match) => {
    const rows = Object.entries(value ?? {}).map(([jsonPath, raw]) => {
      let equals: MockJson;
      try {
        equals = JSON.parse(raw) as MockJson;
      } catch {
        equals = raw;
      }
      return { jsonPath, equals };
    });
    if (rows.length) match.body = rows;
    else delete match.body;
  });
}
</script>

<template>
  <div class="mke-match" :class="{ 'is-open': open }" data-testid="mock-match">
    <span class="mke-match-label">怎么认</span>
    <p v-if="!open" class="mke-match-line mk-mono" :title="summary">{{ summary }}</p>
    <template v-else>
      <div class="mke-grid-method">
        <UiSelect
          size="sm"
          :model-value="api.match.method"
          :options="[...new Set([...METHODS, api.match.method])].map((method) => ({ value: method, label: method }))"
          aria-label="方法"
          data-testid="mock-match-method"
          @change="(value) => update((match) => (match.method = String(value)))"
        />
        <UiInput size="sm" mono :model-value="api.match.path" placeholder="/api/orders/:id" aria-label="路径模式" data-testid="mock-match-path" @update:model-value="(value) => setText('path', value)" />
      </div>
      <UiInput size="sm" mono :model-value="api.match.host ?? ''" placeholder="主机（不写就认集的全部站点）" aria-label="主机" @update:model-value="(value) => setText('host', value)" />
      <span class="mke-match-label">查询参数</span>
      <MockPairs
        :model-value="api.match.query"
        key-label="参数名"
        value-label="参数值"
        key-placeholder="status"
        value-placeholder="pending"
        add-text="一个参数"
        @change="(value) => update((match) => (value ? (match.query = value) : delete match.query))"
      />
      <span class="mke-match-label">请求体字段</span>
      <MockPairs :model-value="bodyRows" key-label="JSONPath" value-label="等于（JSON）" key-placeholder="$.type" value-placeholder='"refund"' add-text="一个字段" @change="setBody" />
      <UiInput size="sm" mono :model-value="api.match.operationName ?? ''" placeholder="GraphQL 操作名（可不填）" aria-label="GraphQL 操作名" @update:model-value="(value) => setText('operationName', value)" />
      <UiInput size="sm" :model-value="api.label" placeholder="接口的名字" aria-label="接口的名字" @update:model-value="(value) => editor.edit(() => (api.label = value))" />
      <p v-if="api.from" class="mke-from">出处：{{ fromLabel(api.from) }}</p>
    </template>
    <UiButton v-if="open" size="xs" variant="ghost" class="mke-match-done" @click="$emit('close')">收起</UiButton>
  </div>
</template>
