<script setup lang="ts">
import { computed, reactive, ref } from "vue";
import { CLOSED_TTL, type TabStash } from "../../shared/tabs/tab-tidy";
import { confirmDialog, promptDialog } from "../../shared/ui/dialog";
import UiButton from "../../shared/ui/controls/UiButton.vue";
import UiCheckbox from "../../shared/ui/controls/UiCheckbox.vue";
import UiIcon from "../../shared/ui/icons/UiIcon.vue";
import UiNotice from "../../shared/ui/feedback/UiNotice.vue";
import UiSkeleton from "../../shared/ui/feedback/UiSkeleton.vue";
import { dateText, hostOf, STASH_SOURCE_TEXT } from "./tabs-view";
import type { TabsContext } from "./use-tabs";

// 「标签页」页下面那块：收起来的（一直留着，整组或单个打开）和最近关掉的（留 7 天）。两块都能折起来。
// 这里能动标签页的只有本人点的「打开」；删除、改名、清空只改扩展里的列表，删和清空先确认。
const props = defineProps<{ tabs: TabsContext }>();
const tabs = props.tabs;
const open = reactive({ stash: true, closed: false });
/** 展开看里面的标签页的那几组 */
const expanded = reactive<Record<string, boolean>>({});
/** 每组打开时的两个选项：在新窗口打开、打开后列表里留一份 */
const options = reactive<Record<string, { newWindow: boolean; keep: boolean }>>({});
const CLOSED_PAGE = 50;
const closedShown = ref(CLOSED_PAGE);
const closedDays = Math.round(CLOSED_TTL / (24 * 60 * 60 * 1000));

/** 最近关掉的按时间倒序（后台按时间正序存） */
const closedList = computed(() => [...tabs.closed.value].sort((a, b) => b.closedAt - a.closedAt));
const stashTabs = computed(() => tabs.stash.value.reduce((sum, set) => sum + set.tabs.length, 0));

function optionsOf(id: string): { newWindow: boolean; keep: boolean } {
  return (options[id] ??= { newWindow: false, keep: false });
}

function openSet(set: TabStash): void {
  const { newWindow, keep } = optionsOf(set.id);
  void tabs.openStash(set.id, { newWindow, keep });
}

async function rename(set: TabStash): Promise<void> {
  const name = await promptDialog("给这一组改个名字", { value: set.name, okText: "改名" });
  const text = name?.trim();
  if (text && text !== set.name) await tabs.renameStash(set.id, text.slice(0, 60));
}

async function removeSet(set: TabStash): Promise<void> {
  const ok = await confirmDialog(`删掉「${set.name}」？`, { message: `这一组的 ${set.tabs.length} 个标签页从列表里删掉，删了就打不开了。`, okText: "删掉", danger: true });
  if (ok) await tabs.removeStash(set.id);
}

async function clearClosed(): Promise<void> {
  const ok = await confirmDialog("清空最近关掉的？", { message: `${tabs.closed.value.length} 条记录全部删掉，之后打不开了。`, okText: "清空", danger: true });
  if (ok) await tabs.clearClosed();
}
</script>

<template>
  <section class="tabs-lib" aria-label="收起来的" data-testid="tabs-stash">
    <button class="tabs-lib-head" type="button" :aria-expanded="open.stash" @click="open.stash = !open.stash">
      <UiIcon name="chevr" size="xs" class="tabs-chev" :class="{ 'is-open': open.stash }" />
      <h2>收起来的</h2>
      <span class="ui-grow">{{ tabs.listsLoaded.value ? `${tabs.stash.value.length} 组 · ${stashTabs} 个` : "" }}</span>
    </button>
    <template v-if="open.stash">
      <p v-if="tabs.auto.value?.count" class="tabs-hint" data-testid="tabs-auto">每日自动收起：{{ dateText(tabs.auto.value.at, tabs.now.value) }} 收起了 {{ tabs.auto.value.count }} 个</p>
      <UiSkeleton v-if="!tabs.listsLoaded.value" kind="row" :count="2" label="正在读收起来的" />
      <p v-else-if="!tabs.stash.value.length" class="tabs-lib-empty" data-testid="tabs-stash-empty">还没有收起来的。方案里的“收起”会把一批标签页连同分组名存在这里，一直留着，整组或单个再打开。</p>
      <ul v-else class="tabs-sets">
        <li v-for="set in tabs.stash.value" :key="set.id" class="tabs-set" :data-testid="`tabs-set-${set.id}`">
          <div class="tabs-set-head">
            <button class="tabs-set-toggle" type="button" :aria-expanded="!!expanded[set.id]" @click="expanded[set.id] = !expanded[set.id]">
              <UiIcon name="chevr" size="xs" class="tabs-chev" :class="{ 'is-open': expanded[set.id] }" />
              <span class="tabs-set-name" :title="set.name">{{ set.name }}</span>
            </button>
            <UiButton size="xs" :busy="!!tabs.busy[`stash:${set.id}`]" data-testid="tabs-set-open" @click="openSet(set)">全部打开</UiButton>
          </div>
          <p class="tabs-set-meta">{{ set.tabs.length }} 个 · {{ dateText(set.createdAt, tabs.now.value) }} · {{ STASH_SOURCE_TEXT[set.source] }}</p>
          <div v-if="expanded[set.id]" class="tabs-set-body">
            <div class="tabs-set-options">
              <UiCheckbox size="sm" :model-value="optionsOf(set.id).newWindow" @change="(on) => (optionsOf(set.id).newWindow = on)">在新窗口打开</UiCheckbox>
              <UiCheckbox size="sm" :model-value="optionsOf(set.id).keep" @change="(on) => (optionsOf(set.id).keep = on)">打开后列表里留一份</UiCheckbox>
            </div>
            <ul class="tabs-lib-rows">
              <li v-for="(tab, index) in set.tabs" :key="`${index}-${tab.url}`" class="tabs-lib-row">
                <button class="tabs-lib-open" type="button" :title="`打开 ${tab.url}`" @click="tabs.openStash(set.id, { tabIndex: index, keep: optionsOf(set.id).keep })">
                  <span class="tabs-row-title">{{ tab.title || hostOf(tab.url) }}</span>
                  <span class="tabs-row-meta"><span class="tabs-row-host">{{ hostOf(tab.url) }}</span><span v-if="tab.pinned">固定的</span><span v-if="tab.group">组「{{ tab.group.title || "没有名字" }}」</span></span>
                </button>
                <UiButton size="xs" variant="ghost" icon="x" :label="`从这一组删掉「${tab.title || hostOf(tab.url)}」`" @click="tabs.removeStash(set.id, index)" />
              </li>
            </ul>
            <div class="tabs-actions">
              <UiButton size="xs" variant="ghost" data-testid="tabs-set-rename" @click="rename(set)">改名</UiButton>
              <UiButton size="xs" variant="ghost" data-testid="tabs-set-remove" @click="removeSet(set)">删掉这一组</UiButton>
            </div>
          </div>
        </li>
      </ul>
    </template>
  </section>

  <section class="tabs-lib" aria-label="最近关掉的" data-testid="tabs-closed">
    <button class="tabs-lib-head" type="button" :aria-expanded="open.closed" data-testid="tabs-closed-toggle" @click="open.closed = !open.closed">
      <UiIcon name="chevr" size="xs" class="tabs-chev" :class="{ 'is-open': open.closed }" />
      <h2>最近关掉的</h2>
      <span class="ui-grow">{{ tabs.listsLoaded.value ? `${tabs.closed.value.length} 个 · 保留 ${closedDays} 天` : "" }}</span>
    </button>
    <template v-if="open.closed">
      <UiSkeleton v-if="!tabs.listsLoaded.value" kind="row" :count="2" label="正在读最近关掉的" />
      <p v-else-if="!closedList.length" class="tabs-lib-empty" data-testid="tabs-closed-empty">最近 {{ closedDays }} 天没有经这里关掉的标签页。方案里“关掉”的会记在这里，{{ closedDays }} 天内能打开回来。</p>
      <template v-else>
        <ul class="tabs-lib-rows">
          <li v-for="tab in closedList.slice(0, closedShown)" :key="tab.id" class="tabs-lib-row">
            <button class="tabs-lib-open" type="button" :title="`打开 ${tab.url}`" :disabled="!!tabs.busy[`closed:${tab.id}`]" @click="tabs.openClosed(tab.id)">
              <span class="tabs-row-title">{{ tab.title || hostOf(tab.url) }}</span>
              <span class="tabs-row-meta"><span class="tabs-row-host">{{ hostOf(tab.url) }}</span><span>{{ dateText(tab.closedAt, tabs.now.value) }}</span><span v-if="tab.reason" class="tabs-row-host">{{ tab.reason }}</span></span>
            </button>
          </li>
        </ul>
        <div class="tabs-actions">
          <UiButton v-if="closedList.length > closedShown" size="xs" variant="ghost" @click="closedShown += CLOSED_PAGE">再显示 {{ Math.min(CLOSED_PAGE, closedList.length - closedShown) }} 个</UiButton>
          <span class="ui-grow" />
          <UiButton size="xs" variant="ghost" :busy="!!tabs.busy.closed" data-testid="tabs-closed-clear" @click="clearClosed">清空</UiButton>
        </div>
      </template>
    </template>
  </section>
  <UiNotice v-if="tabs.listError.value" tone="danger" data-testid="tabs-list-error">{{ tabs.listError.value }}</UiNotice>
</template>
