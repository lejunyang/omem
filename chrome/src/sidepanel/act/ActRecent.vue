<script setup lang="ts">
import { computed, ref } from "vue";
import type { BridgeRecord } from "../../shared/bridge/bridge-messages";
import { recordRow, recordTime } from "../../shared/bridge/bridge-view";

/**
 * 「操作」页的最近记录（设计稿 side-act 最下面）：时间、色点、放行 / 拒绝 / 等批准、方法和路径、依据，一行省略，悬停看全。
 * 后台留最近 50 条（任务结果和写请求判定合在一起），新的在上；默认列 8 条，“全部”展开。
 */
const props = defineProps<{ records: BridgeRecord[] }>();
const all = ref(false);
const rows = computed(() => [...props.records].reverse().map(recordRow));
const shown = computed(() => (all.value ? rows.value : rows.value.slice(0, 8)));
const now = Date.now();
</script>

<template>
  <section class="act-recent" aria-label="最近的记录">
    <div class="side-ph">
      <h2>最近的记录</h2><span class="ui-grow" />
      <button v-if="rows.length > 8" type="button" class="act-link" data-testid="act-recent-all" @click="all = !all">{{ all ? "收起" : `全部 ${rows.length} 条` }}</button>
    </div>
    <p v-if="!rows.length" class="act-recent-empty">还没有记录。助手做完的事和每个写请求的判定会记在这里，最多留 50 条。</p>
    <ol v-else class="act-recent-list" data-testid="act-recent">
      <li v-for="(row, i) in shown" :key="i" :title="[row.verdict, row.method, row.host, row.path, row.basis].filter(Boolean).join(' ')">
        <time>{{ recordTime(row.at, now) }}</time>
        <i class="act-recent-dot" :class="`is-${row.tone}`" aria-hidden="true" />
        <span class="act-recent-text">
          {{ row.verdict }} <b v-if="row.method" class="act-method" :class="{ 'is-delete': row.method === 'DELETE' }">{{ row.method }}</b> {{ row.path }}<span v-if="row.basis" class="act-recent-basis"> · {{ row.basis }}</span>
        </span>
      </li>
    </ol>
  </section>
</template>

<style>
.act-recent {
  display: grid;
  gap: 4px;
  min-width: 0;
}
.act-recent-empty {
  color: var(--muted);
  font-size: 12px;
}
.act-recent-list {
  display: grid;
  margin: 0;
  padding: 0;
  list-style: none;
}
.act-recent-list li {
  display: flex;
  gap: 7px;
  align-items: center;
  min-width: 0;
  padding: 5px 0;
  font-size: 12.5px;
  border-bottom: 1px solid var(--line);
}
.act-recent-list time {
  flex: none;
  color: var(--muted);
  font-family: var(--mono);
  font-size: 11.5px;
}
.act-recent-dot {
  flex: none;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--muted);
}
.act-recent-dot.is-ok {
  background: var(--ok);
}
.act-recent-dot.is-danger {
  background: var(--danger);
}
.act-recent-dot.is-warn {
  background: var(--warn);
}
.act-recent-text {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.act-recent-text .act-method {
  font-family: var(--mono);
  font-size: 11.5px;
}
.act-recent-basis {
  color: var(--muted);
}
</style>
