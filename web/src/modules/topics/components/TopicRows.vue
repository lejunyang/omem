<script setup lang="ts">
import { openCitation } from "../../../store";
import { labelOf, shortTime, type Draft, type Field, type Page, type Reading, type Row } from "../lib/model";
import Icon from "../../../ui/Icon.vue";
import VirtualList from "../../../ui/VirtualList.vue";

const props = defineProps<{ draft: Draft; fields: Field[]; page: Page; preview?: boolean }>();
const status: Record<string, string> = { open: "进行中", waiting: "等待中", done: "已完成", cancelled: "已取消", snoozed: "已暂缓",
  expired: "已过期", candidate: "候选", pending: "未开始", gated: "等确认", doing: "进行中", blocked: "受阻", skipped: "已跳过",
  stale: "待复核", passed: "已通过", rejected: "已拒绝", stopped: "已停止", failed: "未通过", review: "待验收", assign: "待指定验收人" };
const promiseState: Record<string, string> = { waiting: "待跟进", review: "待复查", updated: "已有进展", ended: "已结束",
  superseded: "已更正", withdrawn: "已撤回", paused: "已暂停" };
const name = (id: string) => Object.hasOwn(props.page.people ?? {}, id) ? props.page.people![id] : "未找到当前成员";
function display(v: Reading) {
  if (v.value === undefined) return v.state === "empty" ? "未填写" : "待核实";
  if (typeof v.value === "boolean") return v.value ? "是" : "否";
  const raw = String(v.value);
  const field = props.fields.find(f => f.field === v.field);
  if (["items.owner", "items.promiser", "flows.assignee", "flows.reviewer"].includes(v.field)) return name(raw);
  if (field?.type === "reference" && raw.startsWith("member:")) return name(raw.slice(7));
  if (field?.type === "reference" && raw.startsWith("item:")) return "关联事项";
  if (v.field === "items.promiseState" && Object.hasOwn(promiseState, raw)) return promiseState[raw];
  if (["items.status", "flows.state", "flows.acceptance"].includes(v.field) && Object.hasOwn(status, raw)) return status[raw];
  if (field?.type === "date" && raw.length > 10) return shortTime(raw);
  return raw + (field?.unit ?? "");
}
function cells(row: Row, field: string) {
  return row.values.filter(v => v.field === field);
}
function title(row: Row) {
  const keys = props.draft.root === "records" ? ["records." + props.draft.model?.identity, "records.model"]
    : ["items.title", "pages.title", "definitions.table", "definitions.title"];
  return keys.map(k => cells(row, k).find(v => v.value !== undefined)).filter(v => !!v).map(v => display(v!)).slice(0, props.draft.model ? 2 : 1).join(" · ");
}
const source = (e: string) => /^src:([\w-]+)(?:#L(\d+)(?:-L?(\d+))?)?$/.exec(e);
const wiki = (e: string) => /^page:([^/]+)\/([^#]+)/.exec(e);
const item = (e: string) => /^item:([\w-]+)/.exec(e)?.[1];
function cite(e: string) {
  const s = source(e), w = wiki(e);
  if (s) openCitation({ kind: "source", id: s[1], from: Number(s[2]) || undefined, to: Number(s[3] ?? s[2]) || undefined });
  if (w) openCitation({ kind: "page", space: w[1], slug: w[2] });
}
const label = (e: string) => wiki(e) ? "原页" : source(e)?.[2] ? "原文 " + source(e)![2] + " 行" : "原件";
function timing(v: Reading) {
  return v.recordedAt && v.asOf
    ? [v.confirmedBy && name(v.confirmedBy) + "确认", shortTime(v.asOf) + " 起" + (v.until ? "，到 " + shortTime(v.until) + " 前" : ""),
      shortTime(v.recordedAt) + " 记下"].filter(Boolean).join(" · ") : "";
}
function together(row: Row) {
  const signatures = new Set(row.values.filter(v => v.field.startsWith("records.") && v.recordedAt).map(timing));
  return signatures.size === 1 ? [...signatures][0] : "";
}
function related(row: Row, v: Reading) {
  if (v.field.startsWith("flows.") && v.field !== "flows.stage")
    return cells(row, "flows.stage").find(f => f.key === v.key)?.value;
  if (v.field.startsWith("definitions.") && v.field !== "definitions.column") return v.key;
}
</script>

<template>
  <VirtualList :items="page.rows" :item-key="r => r.ref" :estimate="290" v-slot="{ item: row, index }">
    <article class="record">
      <header>
        <h3>{{ title(row) || "记录 " + (index + 1) }}</h3>
        <span v-if="preview" class="small" :class="row.matches ? 'ok' : 'muted'">{{ row.matches ? "符合条件" : "跳过" }}</span>
        <span v-if="row.values.some(v => v.state === 'conflict')" class="small warn">依据冲突</span>
        <span v-else-if="row.partial" class="small muted">部分信息待核实</span>
        <RouterLink v-if="item(row.ref)" class="origin" :to="'/items/' + item(row.ref)">查看事项 <Icon name="right" :size="12" /></RouterLink>
      </header>
      <p v-if="row.origins.some(o => o.status === 'unknown-history')" class="small warn">部分来源不支持查询历史，未带入当前值。</p>
      <dl>
        <template v-for="column in draft.columns" :key="column.field">
          <dt>{{ column.label || labelOf(fields, column.field) }}</dt>
          <dd>
            <span v-if="!cells(row, column.field).length" class="muted">暂无可核实的依据</span>
            <div v-for="(v, i) in cells(row, column.field)" :key="i" class="value">
              <div>
                <span v-if="related(row, v)" class="muted">{{ related(row, v) }} · </span>
                <RouterLink v-if="fields.find(f => f.field === v.field)?.type === 'reference' && item(String(v.value))" :to="'/items/' + item(String(v.value))">打开关联事项</RouterLink>
                <span v-else :class="{ warn: v.state === 'conflict', muted: v.value === undefined }">{{ display(v) }}</span>
                <span v-if="v.state === 'conflict'" class="small warn"> · 有冲突</span>
                <span v-else-if="v.confirmedBy && !v.recordedAt" class="small ok"> · {{ name(v.confirmedBy) }}确认</span>
                <span v-else-if="v.state === 'reported'" class="small muted"> · 原文说明</span>
                <div v-if="v.recordedAt && !together(row)" class="small muted moment">{{ timing(v) }}</div>
              </div>
              <RouterLink v-if="item(v.evidence) && !item(row.ref)" class="origin" :to="'/items/' + item(v.evidence)">事项 <Icon name="right" :size="12" /></RouterLink>
              <button v-else-if="source(v.evidence) || wiki(v.evidence)" type="button" class="origin" @click="cite(v.evidence)">{{ label(v.evidence) }} <Icon name="right" :size="12" /></button>
            </div>
          </dd>
        </template>
      </dl>
      <footer v-if="together(row)" class="small muted">{{ together(row) }}</footer>
    </article>
  </VirtualList>
</template>

<style scoped>
.record { background: var(--panel); border: 1px solid var(--line); border-radius: var(--radius); padding: 16px 19px; margin-bottom: 15px; overflow-wrap: anywhere; }
footer { margin-top: 13px; border-top: 1px solid var(--line); padding-top: 10px; line-height: 1.65; }
.record header { display: flex; gap: 6px 12px; align-items: baseline; flex-wrap: wrap; border-bottom: 1px solid var(--line); padding-bottom: 10px; margin-bottom: 12px; }
h3 { flex: 1 1 220px; color: var(--ink); font-size: 17px; font-family: var(--serif); line-height: 1.45; margin: 0; }
dl { margin: 0; display: grid; grid-template-columns: minmax(82px, 22%) minmax(0, 1fr); gap: 10px 16px; line-height: 1.55; }
dt { color: var(--ink-2); }
dd { margin: 0; }
.value { display: flex; align-items: baseline; justify-content: space-between; gap: 3px 10px; flex-wrap: wrap; }
.value + .value, .moment { margin-top: 5px; }
.value > div { flex: 1 1 150px; white-space: pre-wrap; }
.origin { display: inline-flex; align-items: center; flex-shrink: 0; background: none; border: 0; padding: 0; cursor: pointer; color: var(--accent); font-size: 12px; }
.origin:hover { text-decoration: underline; }
.ok { color: var(--ok); }
.warn { color: var(--warn); }
@media (max-width: 760px) { .record { padding: 13px 14px; } dl { gap: 10px 12px; grid-template-columns: 76px minmax(0, 1fr); } }
</style>
