<script setup lang="ts">
import { computed, ref } from "vue";
import UiButton from "../shared/ui/controls/UiButton.vue";
import UiExtraIcon from "../shared/ui/icons/UiExtraIcon.vue";
import UiNotice from "../shared/ui/feedback/UiNotice.vue";
import UiSelect from "../shared/ui/controls/UiSelect.vue";
import UiSetRow from "../shared/ui/UiSetRow.vue";
import { useUserStateContext } from "../shared/user-state/use-user-state-context";
import { userStateProfileMatchesUrl } from "../shared/user-state/user-state-profiles";
import type { PopupTab } from "./use-popup-page";

// popup 的「登录态」一行：只切换和停用（设计说明第 10 节第 2 条：popup 不给“新建”）。档案的编辑在 DevTools 的「登录态」页。
// 切换以后已经打开的页面不会自己换账号（docs/v2/adapters/browser-extension.md 第九节的验证结论）：给一句话和“刷新这个标签页”。
const props = defineProps<{ tab: PopupTab | null }>();
const context = useUserStateContext();
/** 刚做完的动作：switched 切到了某一份，disabled 停用了；用来出下面那条提示 */
const done = ref<"switched" | "disabled" | "failed" | null>(null);
const busy = ref(false);

const active = computed(() => context.profiles.value.find((profile) => profile.enabled) ?? null);
/** 这一页能用的档案：域名规则对得上的，加上正在用的那一份（对不上也列出来，免得下拉里看不到现在的值） */
const usable = computed(() =>
  context.profiles.value.filter((profile) => profile.enabled || (props.tab?.url ? userStateProfileMatchesUrl(profile, props.tab.url) : false))
);
const host = computed(() => {
  try {
    return props.tab?.url ? new URL(props.tab.url).hostname : "";
  } catch {
    return "";
  }
});
const matching = computed(() => (props.tab?.url ? context.profiles.value.filter((profile) => userStateProfileMatchesUrl(profile, props.tab!.url)).length : 0));
const sub = computed(() => {
  if (!context.profiles.value.length) return "还没有档案 · 在 DevTools 的 omem 面板里存";
  if (!matching.value) return host.value ? `${host.value} 还没有档案` : "这一页没有能用的档案";
  return `${host.value || "这一页"} 的档案 ${matching.value} 份`;
});
const options = computed(() => [
  { value: "", label: "不用档案" },
  ...usable.value.map((profile) => ({ value: profile.id, label: profile.name, hint: profile.enabled ? "在用" : undefined }))
]);

async function choose(id: string): Promise<void> {
  if (busy.value || id === (active.value?.id ?? "")) return;
  busy.value = true;
  done.value = null;
  try {
    if (id) await context.applyProfile(id);
    else await context.disableProfile();
    // 后台应用成功后才把档案标成启用（use-user-state-context.ts），所以按启用标记判断成没成，不看提示文字。
    const enabledId = context.profiles.value.find((profile) => profile.enabled)?.id ?? "";
    done.value = enabledId !== id ? "failed" : id ? "switched" : "disabled";
  } finally {
    busy.value = false;
  }
}

async function reloadTab(): Promise<void> {
  if (props.tab) await chrome.tabs.reload(props.tab.id).catch(() => undefined);
  window.close();
}
</script>

<template>
  <UiSetRow title="登录态" :sub="sub" divided data-testid="popup-login">
    <template #icon><UiExtraIcon name="key" /></template>
    <template v-if="usable.length" #under>
      <UiSelect
        size="sm"
        :model-value="active?.id ?? ''"
        :options="options"
        :disabled="busy"
        aria-label="这一页用哪一份登录态"
        data-testid="popup-login-select"
        @change="(id) => choose(String(id))"
      />
      <UiNotice v-if="done === 'switched'" tone="accent">
        已切换。已经打开的页面要刷新才会显示这个账号。
        <template #actions><UiButton size="xs" icon="refresh" data-testid="popup-login-reload" @click="reloadTab">刷新这个标签页</UiButton></template>
      </UiNotice>
      <UiNotice v-else-if="done === 'disabled'">已停用。浏览器里留着现在的登录，不会自动换回原来的账号。</UiNotice>
      <UiNotice v-else-if="done === 'failed'" tone="danger">
        {{ context.userStateMessage.value }}
      </UiNotice>
    </template>
  </UiSetRow>
</template>
