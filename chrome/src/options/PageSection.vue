<script setup lang="ts">
import UiCheckbox from "../shared/ui/controls/UiCheckbox.vue";
import HostListEditor from "./HostListEditor.vue";
import UiSetRow from "../shared/ui/UiSetRow.vue";
import type { AdminSettings } from "./use-admin-settings";

// 管理页「这一页、诊断和观察」：侧边栏顶部「这一页」什么时候查（方案第六节「什么时候查」，后台 background/context-service.ts；
// 同意过的站点、“所有网站都查”和侧边栏的询问写的是同一个设置 omem.here.settings），
// 诊断要不要记 console（方案第一节，和侧边栏「诊断」页里的开关是同一个设置 omem.diagnostic.console），
// 观察的标记侧边栏关着时要不要也显示（omem.watch.overlay，后台 background/watch/watch-marks.ts）。
// 稿子里的“观察的上限”是固定的 20 个（后台定的），这里只写出来，不给改。
defineProps<{ settings: AdminSettings }>();
</script>

<template>
  <section class="adm-card" aria-labelledby="adm-here-title" data-testid="admin-here">
    <h2 id="adm-here-title">这一页</h2>
    <p class="adm-lead">侧边栏顶部那一行：当前网页在 omem 里有哪些材料、Wiki 和技能。停留 3 秒后查，同一个地址 15 分钟内只查一次，不调模型。查的时候会把页面地址发给 omem，所以每个站点第一次查之前先问你。</p>
    <div>
      <UiSetRow bare wrap title="侧边栏关着也查" sub="有内容时在工具栏图标上标个数。开了以后，你看过的页面地址会发给 omem。">
        <UiCheckbox :model-value="settings.here.value.background" switch aria-label="侧边栏关着也查" data-testid="admin-here-background" @change="(on) => settings.setHere({ background: on })" />
      </UiSetRow>
      <UiSetRow bare wrap divided title="搜索结果页不查" sub="搜索词就在地址里，默认不发给 omem。">
        <UiCheckbox :model-value="settings.here.value.skipSearch" switch aria-label="搜索结果页不查" data-testid="admin-here-search" @change="(on) => settings.setHere({ skipSearch: on })" />
      </UiSetRow>
      <UiSetRow bare wrap divided title="所有网站都查" sub="开了以后任何站点都不再问，打开的网页地址都会发给 omem。关着时只查你同意过的站点，没同意过的站点在侧边栏问一次。">
        <UiCheckbox :model-value="settings.here.value.allowAll" switch aria-label="所有网站都查" data-testid="admin-here-allow-all" @change="(on) => settings.setHere({ allowAll: on })" />
      </UiSetRow>
      <UiSetRow bare wrap divided title="同意过的站点" :sub="settings.here.value.allowAll ? '已对所有网站同意，这份名单暂时不起作用。' : '在侧边栏点过「这个站点可以」的站点，也可以在这里加。'">
        <template #under>
          <HostListEditor
            :items="settings.here.value.allowed"
            label="同意过的站点"
            empty="还没有同意过的站点。"
            testid="admin-here-allowed"
            :disabled="settings.here.value.allowAll"
            @change="(items) => settings.setHere({ allowed: items })"
          />
        </template>
      </UiSetRow>
      <UiSetRow bare wrap divided title="排除的站点" sub="这些站点上不查，地址不会发给 omem；排除的站点即使同意过也不查。无痕窗口本来就不查。">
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

  <section class="adm-card" aria-labelledby="adm-watch-title" data-testid="admin-watch">
    <h2 id="adm-watch-title">观察</h2>
    <p class="adm-lead">在「选择」里选中一块、点「观察这里」，扩展按间隔看它，变了交给 omem 判断要不要通知你。这个浏览器最多观察 20 块，任务在侧边栏的「观察」里管。</p>
    <div>
      <UiSetRow bare wrap title="侧边栏关着时也显示观察的标记" sub="被观察的那一块画一个虚线框和小胶囊。默认只在侧边栏开着时显示；标记不会进任何截图，也不会被录制记成操作。">
        <UiCheckbox :model-value="settings.watchOverlay.value.always" switch aria-label="侧边栏关着时也显示观察的标记" data-testid="admin-watch-overlay" @change="(on) => settings.setWatchOverlay({ always: on })" />
      </UiSetRow>
    </div>
  </section>
</template>
