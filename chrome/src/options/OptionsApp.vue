<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import type { IconName } from "../shared/ui/icons/icons";
import UiBrand from "../shared/ui/icons/UiBrand.vue";
import UiDialogHost from "../shared/ui/UiDialogHost.vue";
import UiIcon from "../shared/ui/icons/UiIcon.vue";
import UiNotice from "../shared/ui/feedback/UiNotice.vue";
import { useOmem } from "../sidepanel/use-omem";
import ConnectionsSection from "./ConnectionsSection.vue";
import MockSetsSection from "./MockSetsSection.vue";
import OtherSection from "./OtherSection.vue";
import PageSection from "./PageSection.vue";
import SitesSection from "./SitesSection.vue";
import TabsSection from "./TabsSection.vue";
import { useAdminSettings } from "./use-admin-settings";

// 扩展的管理页（manifest 的 options_page，设计说明第 6 节，稿子 admin-*）：照 omem 设置页的骨架，
// 页头一句话；左边按事分组，右边一类的几张卡片，一张卡一件事；窄屏（≤760）分类变成一行横向滚动。
// 只放有后台的几类：连接、允许助手使用的站点、这一页、诊断和观察、标签页（整理标签页的设置）、Mock 集、其他（录制时页面上的控制条、CDP、快捷键）。登录态档案等它的功能，不放入口。
// 分类记在地址的 # 里（#sites），刷新、从别处带 # 打开都落在那一类；侧边栏「管理连接」用 openOptionsPage 打开，落在第一类。

interface Category {
  id: string;
  group: string;
  title: string;
  icon: IconName;
}
const CATEGORIES: Category[] = [
  { id: "connections", group: "连接", title: "omem 连接", icon: "plug" },
  { id: "sites", group: "助手", title: "允许助手使用的站点", icon: "globe" },
  { id: "page", group: "助手", title: "这一页、诊断和观察", icon: "page" },
  { id: "tabs", group: "助手", title: "标签页", icon: "tabs" },
  { id: "mocks", group: "数据", title: "Mock 集", icon: "mock" },
  { id: "other", group: "其他", title: "录制、CDP、快捷键", icon: "gear" }
];

const omem = useOmem();
const settings = useAdminSettings();
const current = ref(CATEGORIES[0].id);
const groups = computed(() => [...new Set(CATEGORIES.map((item) => item.group))].map((group) => ({ group, items: CATEGORIES.filter((item) => item.group === group) })));

function fromHash(): void {
  const id = location.hash.replace(/^#/, "");
  current.value = CATEGORIES.some((item) => item.id === id) ? id : CATEGORIES[0].id;
}

function choose(id: string): void {
  current.value = id;
  history.replaceState(null, "", `#${id}`);
}

// 窄屏时分类是一行横向滚动：换了分类把它滚进视野（从 # 打开时也是）
watch(current, () => nextTick(() => document.querySelector(".adm-nav a.is-on")?.scrollIntoView({ block: "nearest", inline: "nearest" })));

onMounted(() => {
  fromHash();
  window.addEventListener("hashchange", fromHash);
});
onBeforeUnmount(() => window.removeEventListener("hashchange", fromHash));
</script>

<template>
  <div class="adm-page">
    <header class="adm-head">
      <UiBrand class="adm-brand" :size="28" />
      <div>
        <h1>omem 助手 · 管理</h1>
        <p>这台浏览器里扩展的设置。Mock 和登录态的细项在 DevTools 的 omem 面板里改。</p>
      </div>
    </header>
    <div class="adm-layout">
      <nav class="adm-nav" aria-label="设置分类">
        <template v-for="block in groups" :key="block.group">
          <div class="adm-nav-group">{{ block.group }}</div>
          <a
            v-for="item in block.items"
            :key="item.id"
            :href="`#${item.id}`"
            :class="{ 'is-on': current === item.id }"
            :aria-current="current === item.id ? 'page' : undefined"
            :data-testid="`admin-nav-${item.id}`"
            @click.prevent="choose(item.id)"
          >
            <UiIcon :name="item.icon" size="sm" />{{ item.title }}
          </a>
        </template>
      </nav>
      <main class="adm-cards" :aria-label="CATEGORIES.find((item) => item.id === current)?.title">
        <UiNotice v-if="settings.error.value" tone="danger">{{ settings.error.value }}</UiNotice>
        <ConnectionsSection v-if="current === 'connections'" :omem="omem" />
        <SitesSection v-else-if="current === 'sites'" :settings="settings" :omem="omem" />
        <PageSection v-else-if="current === 'page'" :settings="settings" />
        <TabsSection v-else-if="current === 'tabs'" />
        <MockSetsSection v-else-if="current === 'mocks'" :omem="omem" />
        <OtherSection v-else :settings="settings" />
      </main>
    </div>
    <UiDialogHost />
  </div>
</template>
