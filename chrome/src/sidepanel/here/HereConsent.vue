<script setup lang="ts">
import { ref } from "vue";
import { type HereConsentChoice, recordHereConsent } from "../../shared/here/here-settings";
import UiButton from "../../shared/ui/controls/UiButton.vue";

/**
 * 「这一页」那一条的询问（设计说明 3.1 第 3 条、11.12 节）：这个站点本人还没同意过查，后台给的状态是 skip "consent"。
 * 不弹窗，就在原来那一条的位置问一句，三个动作写进 omem.here.settings（shared/here/here-settings.ts 的 recordHereConsent）：
 * 这个站点可以 → allowed；所有网站都可以 → allowAll；这个站点不查 → excluded。
 * 写完后台经 storage.onChanged 收到，同意的立刻查（不再等 3 秒），排除的收起成只显示地址的那一条，以后都不再问。
 * 为什么要问：查询会把页面地址发给 omem（Chrome 应用商店要求在扩展界面里说明收集什么并取得同意）。
 */
const props = defineProps<{ site: string }>();
const busy = ref<HereConsentChoice | null>(null);
const error = ref("");

async function choose(choice: HereConsentChoice): Promise<void> {
  busy.value = choice;
  error.value = "";
  try {
    await recordHereConsent(chrome.storage.local, choice, props.site);
  } catch (reason) {
    error.value = `没存上：${(reason as Error).message}`;
  } finally {
    busy.value = null;
  }
}
</script>

<template>
  <div class="here-ask" role="group" :aria-label="`在 ${props.site} 上查 omem 吗`" data-testid="here-consent">
    <p class="here-ask-q">在 <b>{{ props.site }}</b> 上查 omem？</p>
    <p class="here-ask-sub">看看 omem 里有没有和这一页相关的材料、Wiki 和技能。会把你在这个站点上打开的页面地址发给你连接的 omem。</p>
    <div class="here-ask-acts">
      <UiButton size="xs" variant="primary" :busy="busy === 'site'" :disabled="!!busy" data-testid="here-consent-site" @click="choose('site')">这个站点可以</UiButton>
      <UiButton size="xs" :busy="busy === 'all'" :disabled="!!busy" data-testid="here-consent-all" @click="choose('all')">所有网站都可以</UiButton>
      <UiButton size="xs" variant="ghost" :busy="busy === 'never'" :disabled="!!busy" data-testid="here-consent-never" @click="choose('never')">这个站点不查</UiButton>
    </div>
    <p v-if="error" class="here-ask-err" role="alert">{{ error }}</p>
  </div>
</template>

<style>
.here-ask {
  display: grid;
  gap: 4px;
  min-width: 0;
  padding: 8px 10px 9px;
  font-size: 12.5px;
  border-bottom: 1px solid var(--line);
  background: var(--panel);
}
.here-ask-q {
  min-width: 0;
  color: var(--ink);
  overflow-wrap: anywhere;
}
.here-ask-q b {
  font-weight: 600;
}
.here-ask-sub {
  min-width: 0;
  color: var(--muted);
  font-size: 12px;
  line-height: 1.5;
}
.here-ask-acts {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 3px;
}
.here-ask-err {
  color: var(--danger);
  font-size: 12px;
}
</style>
