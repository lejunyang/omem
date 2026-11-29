<script setup lang="ts">
import UiCheckbox from "../../shared/ui/UiCheckbox.vue";
import UiExtraIcon from "../../shared/ui/UiExtraIcon.vue";
import type { ExtraIconName } from "../../shared/ui/extra-icons";
import UiIcon from "../../shared/ui/UiIcon.vue";
import type { IconName } from "../../shared/ui/icons";

// DevTools 面板左边的导航（设计说明第 4 节，稿子 panel-network / panel-login）：一列 136px，
// 上面五页（网络、Mock、登录态、设备模拟、资源搜索），底部 CDP 增强开关和管理页。
// 页面 id 沿用原来的 user-state / device-emulation（e2e 的 data-testid 是 panel-tab-<id>），界面上叫“登录态”。
export type PanelPage = "network" | "mock" | "user-state" | "device-emulation" | "resource-search";

defineProps<{ modelValue: PanelPage; mockOn: boolean; cdpOn: boolean }>();
const emit = defineEmits<{ "update:modelValue": [value: PanelPage]; cdp: [on: boolean] }>();

const pages: Array<{ id: PanelPage; title: string; icon?: IconName; extra?: ExtraIconName }> = [
  { id: "network", title: "网络", extra: "pulse" },
  { id: "mock", title: "Mock", icon: "mock" },
  { id: "user-state", title: "登录态", extra: "key" },
  { id: "device-emulation", title: "设备模拟", extra: "phone" },
  { id: "resource-search", title: "资源搜索", icon: "search" }
];

const manifest = chrome.runtime.getManifest?.() as (chrome.runtime.Manifest & { options_page?: string; options_ui?: unknown }) | undefined;
/** 管理页是 manifest 的 options_page（src/options/）；manifest 里没有时不放入口，免得点了没反应。 */
const hasManagePage = !!(manifest?.options_page || manifest?.options_ui);

function openManagePage(): void {
  void chrome.runtime.openOptionsPage?.().catch(() => undefined);
}
</script>

<template>
  <nav class="pn-rail" aria-label="omem 面板">
    <div class="pn-brand"><span aria-hidden="true">o</span><strong>omem</strong></div>
    <button
      v-for="page in pages"
      :key="page.id"
      type="button"
      class="pn-rail-item"
      :class="{ 'is-on': modelValue === page.id }"
      :data-testid="`panel-tab-${page.id}`"
      :aria-current="modelValue === page.id ? 'page' : undefined"
      :title="page.title"
      @click="emit('update:modelValue', page.id)"
    >
      <UiIcon v-if="page.icon" :name="page.icon" />
      <UiExtraIcon v-else-if="page.extra" :name="page.extra" />
      <span class="ui-grow">{{ page.title }}</span>
      <span v-if="page.id === 'mock' && mockOn" class="pn-rail-dot" title="有开着的 Mock 规则" />
    </button>
    <span class="ui-grow" />
    <div class="pn-rail-foot">
      <UiCheckbox
        switch
        size="sm"
        :model-value="cdpOn"
        data-testid="panel-cdp-toggle"
        :title="cdpOn ? 'CDP 增强已开启：Chrome 顶部会显示调试提示条。' : '开启后可用禁用缓存、限速，Mock 改得更全；Chrome 顶部会显示调试提示条。'"
        @change="(on) => emit('cdp', on)"
      >
        CDP 增强
      </UiCheckbox>
      <button v-if="hasManagePage" type="button" class="pn-rail-item" title="管理页" data-testid="panel-manage" @click="openManagePage">
        <UiIcon name="gear" /><span class="ui-grow">管理页</span>
      </button>
    </div>
  </nav>
</template>

<style>
.pn-rail {
  display: flex;
  flex-direction: column;
  gap: 2px;
  width: 136px;
  min-height: 0;
  padding: 10px 6px;
  overflow: auto;
  border-right: 1px solid var(--line);
  background: var(--sunken);
}
.pn-brand {
  display: flex;
  gap: 7px;
  align-items: center;
  margin: 0 6px 12px;
  white-space: nowrap;
}
.pn-brand span {
  display: grid;
  place-items: center;
  width: 20px;
  height: 20px;
  color: var(--panel);
  font-size: 12px;
  font-weight: 700;
  line-height: 1;
  border-radius: 6px;
  background: var(--ink);
}
.pn-brand strong {
  font-size: 13.5px;
  font-weight: 650;
}
.pn-rail-item {
  display: flex;
  flex: none;
  gap: 8px;
  align-items: center;
  height: 30px;
  padding: 0 8px;
  color: var(--ink-2);
  font: inherit;
  text-align: left;
  white-space: nowrap;
  border: 0;
  border-radius: 7px;
  background: transparent;
  cursor: pointer;
}
.pn-rail-item:hover {
  color: var(--ink);
  background: var(--hover);
}
.pn-rail-item .ui-icon {
  color: var(--muted);
}
.pn-rail-item.is-on {
  color: var(--ink);
  font-weight: 600;
  background: var(--panel);
  box-shadow: 0 0 0 1px var(--line), 0 1px 2px rgba(20, 20, 20, 0.04);
}
.pn-rail-item.is-on .ui-icon {
  color: var(--accent);
}
.pn-rail-dot {
  flex: none;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--ok);
}
.pn-rail-foot {
  display: grid;
  gap: 4px;
  padding: 8px 2px 0;
}
.pn-rail-foot .ui-check {
  padding: 4px 6px;
  color: var(--ink-2);
  white-space: nowrap;
}
/* 窄的面板（DevTools 停在右边）：只留图标，名字放进悬停提示 */
@media (max-width: 720px) {
  .pn-rail {
    width: 52px;
  }
  .pn-brand strong,
  .pn-rail-item .ui-grow,
  .pn-rail-foot .ui-check-text {
    display: none;
  }
  .pn-brand {
    margin: 0 auto 12px;
  }
  .pn-rail-item {
    position: relative;
    justify-content: center;
    padding: 0;
  }
  .pn-rail-dot {
    position: absolute;
    top: 6px;
    right: 9px;
  }
  .pn-rail-foot {
    justify-items: center;
  }
}
</style>
