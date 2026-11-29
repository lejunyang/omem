<script setup lang="ts">
import UiCheckbox from "../shared/ui/UiCheckbox.vue";
import HostListEditor from "./HostListEditor.vue";
import UiSetRow from "../shared/ui/UiSetRow.vue";
import type { AdminSettings } from "./use-admin-settings";

// 管理页「这一页和诊断」：侧边栏顶部「这一页」什么时候查（方案第六节「什么时候查」，后台 background/context-service.ts），
// 和诊断要不要记 console（方案第一节，和侧边栏「诊断」页里的开关是同一个设置 omem.diagnostic.console）。
// 稿子里这一类还有“盯住的上限”，等盯住那一期。
defineProps<{ settings: AdminSettings }>();
</script>

<template>
  <section class="adm-card" aria-labelledby="adm-here-title" data-testid="admin-here">
    <h2 id="adm-here-title">这一页</h2>
    <p class="adm-lead">侧边栏顶部那一行：当前网页在 omem 里有哪些原件、Wiki 和技能。停留 3 秒后查，同一个地址 15 分钟内只查一次，不调模型。</p>
    <div>
      <UiSetRow bare wrap title="侧边栏关着也查" sub="有内容时在工具栏图标上标个数。开了以后，你看过的页面地址会发给 omem。">
        <UiCheckbox :model-value="settings.here.value.background" switch aria-label="侧边栏关着也查" data-testid="admin-here-background" @change="(on) => settings.setHere({ background: on })" />
      </UiSetRow>
      <UiSetRow bare wrap divided title="搜索结果页不查" sub="搜索词就在地址里，默认不发给 omem。">
        <UiCheckbox :model-value="settings.here.value.skipSearch" switch aria-label="搜索结果页不查" data-testid="admin-here-search" @change="(on) => settings.setHere({ skipSearch: on })" />
      </UiSetRow>
      <UiSetRow bare wrap divided title="排除的站点" sub="这些站点上不查，地址不会发给 omem。无痕窗口本来就不查。">
        <template #under>
          <HostListEditor
          :items="settings.here.value.excluded"
          label="排除的站点"
          empty="没有排除的站点。"
          testid="admin-here-excluded"
            @change="(items) => settings.setHere({ excluded: items })"
          />
        </template>
      </UiSetRow>
    </div>
  </section>

  <section class="adm-card" aria-labelledby="adm-diag-title" data-testid="admin-diagnostic">
    <h2 id="adm-diag-title">诊断</h2>
    <p class="adm-lead">已授权的站点上，扩展一直留着最近的报错和失败的请求，侧边栏「诊断」页里看、交给 omem。</p>
    <div>
      <UiSetRow bare wrap title="也记下 console.warn 和 console.error" sub="开了以后，DevTools 的 Console 里这些消息的来源行会显示成扩展脚本，所以默认关。异常、未处理的拒绝和资源加载失败一直会记。">
        <UiCheckbox :model-value="settings.consoleOn.value" switch aria-label="也记下 console.warn 和 console.error" data-testid="admin-console" @change="settings.setConsole" />
      </UiSetRow>
    </div>
  </section>
</template>
