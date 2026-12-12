<script setup lang="ts">
import { computed, ref } from "vue";
import UiBadge from "../../shared/ui/feedback/UiBadge.vue";
import UiButton from "../../shared/ui/controls/UiButton.vue";
import UiCheckbox from "../../shared/ui/controls/UiCheckbox.vue";
import { KEEP_AREAS, keepFromSelection, keepSize, pickKey, type KeepArea, type PickRow } from "../login-settings-view";
import type { LoginKeep } from "../../../../src/adapters/remote/bridge/browser-login-contract.ts";

/**
 * “只存选中的几项”的勾选框：按 Cookie / localStorage / sessionStorage 三组列出键名，值只显示长度。
 * 行由外面给（这一页现取的，或读不到时档案里已有的），这里只管勾选和换成 keep；保存由外面走 configure。
 */
const props = defineProps<{ rows: PickRow[]; initial: Set<string>; busy?: boolean }>();
const emit = defineEmits<{ save: [keep: LoginKeep]; cancel: [] }>();
const selected = ref(new Set(props.initial));

const groups = computed(() =>
  KEEP_AREAS.map(({ area, label }) => ({ area, label, rows: props.rows.filter((row) => row.area === area) })).filter((group) => group.rows.length)
);
const chosen = computed(() => keepSize(keepFromSelection(props.rows, selected.value)));

function toggle(row: PickRow, on: boolean): void {
  const next = new Set(selected.value);
  if (on) next.add(pickKey(row.area, row.name));
  else next.delete(pickKey(row.area, row.name));
  selected.value = next;
}

function groupState(area: KeepArea): { on: boolean; mixed: boolean } {
  const rows = props.rows.filter((row) => row.area === area);
  const count = rows.filter((row) => selected.value.has(pickKey(row.area, row.name))).length;
  return { on: count > 0 && count === rows.length, mixed: count > 0 && count < rows.length };
}

/** 组标题上的勾：全勾或全不勾这一组 */
function toggleGroup(area: KeepArea, on: boolean): void {
  const next = new Set(selected.value);
  for (const row of props.rows) if (row.area === area) on ? next.add(pickKey(area, row.name)) : next.delete(pickKey(area, row.name));
  selected.value = next;
}

function meta(row: PickRow): string {
  if (row.missing) return "现在没有";
  const parts = [row.length === null ? "" : `•••• ${row.length}`];
  if (row.count > 1) parts.push(`${row.count} 条同名`);
  return parts.filter(Boolean).join(" · ");
}
</script>

<template>
  <div class="login-pick" data-testid="login-keep-picker">
    <p v-if="!groups.length" class="pn-help">这一页和档案里都还没有 cookie 或存储。先在这个标签页登录好，再来选。</p>
    <div v-for="group in groups" :key="group.area" class="login-pick-group">
      <UiCheckbox
        size="sm"
        :model-value="groupState(group.area).on"
        :mixed="groupState(group.area).mixed"
        :data-testid="`login-pick-all-${group.area}`"
        @change="(on) => toggleGroup(group.area, on)"
      >
        <strong>{{ group.label }}</strong> <span class="ui-muted">{{ group.rows.length }} 个键</span>
      </UiCheckbox>
      <ul>
        <li v-for="row in group.rows" :key="row.name">
          <UiCheckbox
            size="sm"
            :model-value="selected.has(pickKey(row.area, row.name))"
            :data-testid="`login-pick-${row.area}-${row.name}`"
            @change="(on) => toggle(row, on)"
          >
            <span class="login-pick-name ui-ellipsis" :title="row.name">{{ row.name }}</span>
          </UiCheckbox>
          <UiBadge v-if="row.httpOnly" size="sm" tone="outline">HttpOnly</UiBadge>
          <small class="ui-muted login-pick-meta">{{ meta(row) }}</small>
        </li>
      </ul>
    </div>
    <div class="pn-row">
      <UiButton size="sm" variant="accent" :busy="props.busy" :disabled="!chosen" data-testid="login-keep-save" @click="emit('save', keepFromSelection(props.rows, selected))">
        只存这 {{ chosen }} 项
      </UiButton>
      <UiButton size="sm" variant="ghost" :disabled="props.busy" data-testid="login-keep-cancel" @click="emit('cancel')">取消</UiButton>
      <span v-if="!chosen" class="pn-help">至少勾一项</span>
    </div>
  </div>
</template>

<style>
.login-pick {
  display: grid;
  gap: 8px;
  min-width: 0;
  padding: 8px 10px;
  border: 1px solid var(--line);
  border-radius: var(--radius);
  background: var(--sunken);
}
.login-pick-group {
  display: grid;
  gap: 2px;
  min-width: 0;
}
.login-pick-group ul {
  display: grid;
  gap: 1px;
  max-height: 180px;
  margin: 0;
  padding: 0 0 0 20px;
  overflow-y: auto;
  list-style: none;
}
.login-pick-group li {
  display: flex;
  gap: 6px;
  align-items: center;
  min-width: 0;
  min-height: 24px;
}
.login-pick-group li > .ui-check {
  flex: 0 1 auto;
  min-width: 0;
}
.login-pick-group .ui-check-text {
  display: flex;
  gap: 6px;
  min-width: 0;
  overflow: hidden;
}
.login-pick-name {
  display: block;
  min-width: 0;
  font-family: var(--mono);
  font-size: 11.5px;
}
.login-pick-meta {
  flex: none;
  margin-left: auto;
  font-family: var(--mono);
  font-size: 11px;
}
</style>
