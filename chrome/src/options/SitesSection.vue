<script setup lang="ts">
import UiBadge from "../shared/ui/UiBadge.vue";
import UiNotice from "../shared/ui/UiNotice.vue";
import HostListEditor from "./HostListEditor.vue";
import type { AdminSettings } from "./use-admin-settings";

// 管理页「允许助手使用的站点」（方案 docs/v2/browser-extension.md 第四节「站点名单」「审的是写请求」）。
// 现在只存名单：助手操作浏览器的通道还在做，没有功能读它，页面上照实说“上线后生效”。
// 稿子里的“能做什么”下拉、用过几次、在场判定这几块都等那一期的后台，这次不放。
defineProps<{ settings: AdminSettings }>();

/** 每行旁边那一句：带星号的写明也包括域名本身（Chrome 的 match pattern 就是这样） */
function describe(pattern: string): string {
  return pattern.startsWith("*.") ? `${pattern.slice(2)} 和它的所有子域名` : "只这一个主机";
}
</script>

<template>
  <section class="adm-card" aria-labelledby="adm-sites-title" data-testid="admin-sites">
    <h2 id="adm-sites-title">允许助手使用的站点<span class="ui-grow" /><UiBadge>{{ settings.sites.value.length }} 个</UiBadge></h2>
    <p class="adm-lead">加进来就是同意助手读这些站点，用的是你在这台浏览器里的登录；写请求另有审批。名单之外的站点，助手什么都不做。</p>
    <UiNotice tone="default" :live="false">助手操作浏览器的功能上线后生效；现在还没有功能读这份名单。</UiNotice>
    <HostListEditor
      :items="settings.sites.value"
      label="允许助手使用的站点"
      empty="名单是空的：助手不会在这台浏览器里打开或读任何站点。"
      :describe="describe"
      testid="admin-sites"
      @change="settings.setSites"
    />
  </section>
</template>
