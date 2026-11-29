<script setup lang="ts">
import { computed } from "vue";
import { CONTEXT_GROUP_TITLES, type ContextItem, type PageContextResult, pageContextHash } from "../shared/page-context";
import type { IconName } from "../shared/ui/icons";
import UiIcon from "../shared/ui/UiIcon.vue";
import UiSheet from "../shared/ui/UiSheet.vue";

/**
 * 「这一页」点开的单子（设计稿 side-here）：按组列出这一页在 omem 里的原件、Wiki、相近的页面和记忆、技能，
 * 每项链到 omem 网页上对应的地方（webUrl 由连接算；经配对设备转的连接没有网页地址，就只列不链）。
 * 技能后面的「在这一页上用」和盯住任务要等后面的功能，这一版不放按钮。
 */
const props = defineProps<{ open: boolean; result: PageContextResult | null; webUrl: (hash: string) => string | null }>();
const emit = defineEmits<{ close: [] }>();

const SOURCE_KINDS: Record<string, string> = { web: "网页", note: "笔记", doc: "文档", chat: "聊天", image: "图片", clip: "剪藏", code: "代码", meeting: "会议" };

function icon(item: ContextItem): IconName {
  if (item.type === "page") return "book";
  if (item.type === "memory") return "spark";
  if (item.type === "skill") return "wand";
  return item.kind === "image" ? "image" : "page";
}

function day(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const today = new Date();
  if (date.toDateString() === today.toDateString()) return `今天 ${date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
  return `${date.getMonth() + 1} 月 ${date.getDate()} 日`;
}

function sub(item: ContextItem): string {
  if (item.type === "source") return [SOURCE_KINDS[item.kind] ?? item.kind, day(item.updatedAt)].filter(Boolean).join(" · ");
  if (item.type === "page") return item.snippet || "Wiki";
  if (item.type === "memory") return item.snippet || "记忆";
  return item.description;
}

function title(item: ContextItem): string {
  return item.type === "skill" ? item.name : item.title;
}

const groups = computed(() =>
  (props.result?.groups ?? []).map((group) => ({
    ...group,
    title: CONTEXT_GROUP_TITLES[group.id],
    rows: group.items.map((item) => ({ item, href: props.webUrl(pageContextHash(item)) }))
  }))
);
</script>

<template>
  <UiSheet :open="props.open" title="这一页在 omem 里" testid="here-sheet" @close="emit('close')">
    <p class="here-hint">按地址和标题找，不调模型</p>
    <section v-for="group in groups" :key="group.id" class="here-group" :aria-label="group.title">
      <h3 class="here-group-title">
        <span>{{ group.title }}</span><span class="here-group-total">{{ group.total > group.rows.length ? `${group.rows.length} / ${group.total}` : group.total }}</span>
      </h3>
      <component
        :is="row.href ? 'a' : 'div'"
        v-for="(row, index) in group.rows"
        :key="index"
        class="here-item"
        :href="row.href ?? undefined"
        :target="row.href ? '_blank' : undefined"
        :rel="row.href ? 'noreferrer' : undefined"
      >
        <UiIcon :name="icon(row.item)" size="sm" />
        <span class="here-item-main">
          <span>{{ title(row.item) }}</span>
          <small v-if="sub(row.item)">{{ sub(row.item) }}</small>
        </span>
        <UiIcon v-if="row.href" name="ext" size="xs" class="here-item-ext" />
      </component>
    </section>
  </UiSheet>
</template>

<style>
.here-hint {
  padding: 0 6px;
  color: var(--muted);
  font-size: 11.5px;
}
.here-group {
  display: grid;
  gap: 2px;
  min-width: 0;
}
.here-group-title {
  display: flex;
  gap: 6px;
  align-items: center;
  padding: 8px 6px 3px;
  color: var(--muted);
  font-size: 11.5px;
  font-weight: 600;
  letter-spacing: 0.03em;
}
.here-group-title > span:first-child {
  flex: 1;
  min-width: 0;
}
.here-group-total {
  font-weight: 400;
}
.here-item {
  display: flex;
  gap: 8px;
  align-items: center;
  min-width: 0;
  padding: 6px;
  color: inherit;
  border-radius: 7px;
}
a.here-item:hover {
  text-decoration: none;
  background: var(--hover);
}
.here-item:focus-visible {
  outline-offset: -2px;
}
.here-item > .ui-icon {
  color: var(--muted);
}
.here-item-main {
  display: grid;
  flex: 1;
  grid-template-columns: minmax(0, 1fr);
  min-width: 0;
}
.here-item-main span,
.here-item-main small {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.here-item-main small {
  color: var(--muted);
  font-size: 11px;
}
.here-item-ext {
  opacity: 0;
}
a.here-item:hover .here-item-ext,
a.here-item:focus-visible .here-item-ext {
  opacity: 1;
}
</style>
