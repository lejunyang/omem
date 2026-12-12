<script setup lang="ts">
import { computed, ref } from "vue";
import { CONTEXT_GROUP_TITLES, type ContextItem, type PageContextResult, pageContextHash } from "../../shared/here/page-context";
import type { IconName } from "../../shared/ui/icons/icons";
import UiButton from "../../shared/ui/controls/UiButton.vue";
import UiDot from "../../shared/ui/feedback/UiDot.vue";
import UiIcon from "../../shared/ui/icons/UiIcon.vue";
import UiSheet from "../../shared/ui/UiSheet.vue";
import type { WatchLocator, WatchTask } from "../../shared/watch/watch-task";
import { WATCH_STATE_LABELS, watchShownState, watchStateTone } from "../../shared/watch/watch-view";
import type { HereWatches } from "./use-here-watches";

/**
 * 「这一页」点开的单子（设计稿 side-here）：按组列出这一页在 omem 里的材料、Wiki、相近的页面和记忆、技能，
 * 每项链到 omem 网页上对应的地方（webUrl 由连接算；经配对设备转的连接没有网页地址，就只列不链）。
 * 观察这一页的任务放在最后，每条写条件那句话（长了省略）：本地的可以暂停 / 继续、点了跳到「观察」页那一条；
 * 别的浏览器建的标出来，链到规则页（「观察」页里可以接手）。有定位的每条后面一个「在页面上看」：滚到并闪一下那一块。
 * 技能后面的「在这一页上用」要等后面的功能，这一版不放按钮。
 */
const props = defineProps<{ open: boolean; result: PageContextResult | null; webUrl: (hash: string) => string | null; watches?: HereWatches }>();
const emit = defineEmits<{ close: []; "open-watch": [id: string] }>();
const watchError = ref("");
const watchBusy = ref<string | null>(null);

/** 单子里的暂停 / 继续：直接调后台，失败写在这一组下面 */
async function togglePause(task: WatchTask): Promise<void> {
  if (!props.watches || watchBusy.value) return;
  watchBusy.value = task.id;
  watchError.value = (await props.watches.setPaused(task.id, !task.paused)) ?? "";
  watchBusy.value = null;
}
/** 在页面上滚到并闪一下这一块：找不到等失败写在这一组下面（和暂停的失败同一处） */
async function locate(item: { url?: string; locator?: WatchLocator }): Promise<void> {
  if (!props.watches) return;
  watchError.value = (await props.watches.locate(item)) ?? "";
}
const localWatches = computed(() => props.watches?.local.value ?? []);
const remoteWatches = computed(() => props.watches?.remote.value ?? []);

const SOURCE_KINDS: Record<string, string> = { web: "网页", note: "笔记", doc: "文档", chat: "聊天", image: "图片", clip: "剪藏", code: "代码", meeting: "会议" };

function icon(item: ContextItem): IconName {
  if (item.type === "page") return "book";
  if (item.type === "memory") return "spark";
  if (item.type === "skill") return "wand";
  if (item.type === "watch") return "watch";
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
  if (item.type === "watch") return ["另一台浏览器上建的", item.condition ? item.title : "", item.paused ? "已暂停" : item.state === "rule_stopped" ? "规则已停" : ""].filter(Boolean).join(" · ");
  return item.description;
}

function title(item: ContextItem): string {
  return item.type === "skill" ? item.name : item.title;
}

// 观察的那一组不按 omem 返回的列：本地的为准，单独画在最后（见模板）
const groups = computed(() =>
  (props.result?.groups ?? []).filter((group) => group.id !== "watches").map((group) => ({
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
    <section v-if="localWatches.length || remoteWatches.length" class="here-group" aria-label="观察这一页的" data-testid="here-watches">
      <h3 class="here-group-title">
        <span>{{ CONTEXT_GROUP_TITLES.watches }}</span><span class="here-group-total">{{ localWatches.length + remoteWatches.length }}</span>
      </h3>
      <div v-for="task in localWatches" :key="task.id" class="here-item here-watch" data-testid="here-watch">
        <UiDot :tone="watchStateTone(watchShownState(task))" :label="WATCH_STATE_LABELS[watchShownState(task)]" />
        <button type="button" class="here-item-main here-watch-open" title="在「观察」页里看这一条" @click="emit('open-watch', task.id)">
          <span :title="task.condition">{{ task.condition }}</span>
          <small>{{ task.label }} · {{ WATCH_STATE_LABELS[watchShownState(task)] }}</small>
        </button>
        <UiButton size="xs" variant="ghost" icon="select" label="在页面上看" data-testid="here-watch-locate" @click="locate(task)" />
        <UiButton
          v-if="task.state !== 'invalid'"
          size="xs"
          :data-testid="task.paused ? 'here-watch-resume' : 'here-watch-pause'"
          :busy="watchBusy === task.id"
          @click="togglePause(task)"
        >{{ task.paused ? "继续" : "暂停" }}</UiButton>
      </div>
      <div v-for="item in remoteWatches" :key="item.id" class="here-item here-watch" data-testid="here-watch-elsewhere">
        <UiIcon name="watch" size="sm" />
        <component
          :is="props.webUrl(pageContextHash(item)) ? 'a' : 'span'"
          class="here-item-main here-watch-link"
          :href="props.webUrl(pageContextHash(item)) ?? undefined"
          :target="props.webUrl(pageContextHash(item)) ? '_blank' : undefined"
          :rel="props.webUrl(pageContextHash(item)) ? 'noreferrer' : undefined"
          :title="props.webUrl(pageContextHash(item)) ? '在 omem 的规则页上看' : undefined"
        ><span :title="item.condition ?? item.title">{{ item.condition ?? item.title }}</span><small>{{ sub(item) }}</small></component>
        <!-- 定位来自 omem（登记时的那一块）：有才给，点了在这一页上滚过去闪一下 -->
        <UiButton v-if="item.locator && item.url" size="xs" variant="ghost" icon="select" label="在页面上看" data-testid="here-watch-locate" @click="locate(item)" />
      </div>
      <p v-if="watchError" class="here-hint" role="alert">{{ watchError }}</p>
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
.here-watch-open {
  padding: 0;
  color: inherit;
  font: inherit;
  text-align: left;
  border: 0;
  background: none;
  cursor: pointer;
}
.here-watch-open:hover span {
  color: var(--accent);
}
a.here-watch-link {
  color: inherit;
}
a.here-watch-link:hover {
  text-decoration: none;
}
a.here-watch-link:hover span {
  color: var(--accent);
}
a.here-item:hover .here-item-ext,
a.here-item:focus-visible .here-item-ext {
  opacity: 1;
}
</style>
