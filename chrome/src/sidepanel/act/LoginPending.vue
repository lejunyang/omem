<script setup lang="ts">
import UiButton from "../../shared/ui/controls/UiButton.vue";
import UiNotice from "../../shared/ui/feedback/UiNotice.vue";
import type { OmemContext } from "../use-omem";

// 正在登录时的提示：确认码和“在打开的页面里点「允许」”。侧边栏（连接行上点了「登录」）和管理页的连接卡都用。
const props = defineProps<{ omem: OmemContext }>();
const pending = props.omem.pending;
</script>

<template>
  <UiNotice v-if="pending" tone="accent" class="login-pending" data-testid="login-pending">
    <strong>在打开的页面里点「允许」</strong><br />
    确认码 <code>{{ pending.code }}</code>，和页面上显示的一致再允许。{{ pending.browserUser ? `浏览器里已登录为 ${pending.browserUser}，点一下即可。` : "浏览器里还没登录这个 omem，先登录再允许。" }}
    <template #actions>
      <a :href="pending.url" target="_blank" rel="noreferrer">重新打开确认页</a>
      <UiButton size="xs" variant="ghost" @click="props.omem.cancelLogin()">取消</UiButton>
    </template>
  </UiNotice>
</template>
