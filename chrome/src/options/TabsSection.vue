<script setup lang="ts">
import { onMounted, ref } from "vue";
import { DEFAULT_TAB_SETTINGS, type TabSettings } from "../shared/tabs/tab-tidy";
import UiCheckbox from "../shared/ui/controls/UiCheckbox.vue";
import UiInput from "../shared/ui/controls/UiInput.vue";
import UiNotice from "../shared/ui/feedback/UiNotice.vue";
import UiSegmented from "../shared/ui/controls/UiSegmented.vue";
import UiSetRow from "../shared/ui/UiSetRow.vue";
import { tabsAsk, TabsError } from "../sidepanel/tabs/use-tabs";
import { failureText, parseIdleDays } from "../sidepanel/tabs/tabs-view";

// 管理页「标签页」：整理标签页的四个设置（后台存 omem.tabs.settings，经 omem-tabs:settings:get|set 读写，不直接碰 storage）。
// 两个开关默认关：自动收起、允许助手查看全部标签页。后者打开以后助手在对话里能读清单、提方案，但动标签页仍要本人在侧边栏点「应用」。
const settings = ref<TabSettings>({ ...DEFAULT_TAB_SETTINGS });
const loaded = ref(false);
const error = ref("");
const daysText = ref(String(DEFAULT_TAB_SETTINGS.idleDays));
const daysError = ref("");
const saved = ref("");
let savedTimer = 0;

const URL_OPTIONS: Array<{ value: TabSettings["urls"]; label: string; title: string }> = [
  { value: "redacted", label: "完整地址（遮盖后）", title: "地址按扩展统一的遮盖规则处理过再发：看着像令牌、密钥这类的参数值换成占位" },
  { value: "origin", label: "只发站点", title: "只有协议、主机和端口，路径和参数都不发" }
];

onMounted(async () => {
  try {
    settings.value = (await tabsAsk({ type: "omem-tabs:settings:get" })).settings;
    daysText.value = String(settings.value.idleDays);
  } catch (failure) {
    error.value = failureText((failure as TabsError).reason, (failure as Error).message);
  } finally {
    loaded.value = true;
  }
});

/** 改一项就存一项；后台合并后回完整的设置 */
async function save(patch: Partial<TabSettings>): Promise<void> {
  error.value = "";
  try {
    settings.value = (await tabsAsk({ type: "omem-tabs:settings:set", settings: patch })).settings;
    daysText.value = String(settings.value.idleDays);
    saved.value = "已保存";
    window.clearTimeout(savedTimer);
    savedTimer = window.setTimeout(() => (saved.value = ""), 1600);
  } catch (failure) {
    error.value = failureText((failure as TabsError).reason, (failure as Error).message);
  }
}

function saveDays(): void {
  const days = parseIdleDays(daysText.value);
  if (days === null) {
    daysError.value = "填 1 到 3650 之间的整数";
    return;
  }
  daysError.value = "";
  if (days !== settings.value.idleDays) void save({ idleDays: days });
}
</script>

<template>
  <section class="adm-card" aria-labelledby="adm-tabs-title" data-testid="admin-tabs">
    <h2 id="adm-tabs-title">整理标签页</h2>
    <p class="adm-lead">侧边栏「标签页」页用的设置。方案先给你看，你点「应用」才会分组、收起或关掉；关掉的在「最近关掉的」里留 7 天。<span v-if="saved" class="ui-muted" role="status">{{ saved }}</span></p>
    <UiNotice v-if="error" tone="danger">{{ error }}</UiNotice>
    <div>
      <UiSetRow bare wrap title="多久算没看（天）" sub="超过这么多天没切到的，算进「N 天没看的」，自动收起也按它。浏览器没记最后访问时间的不算。">
        <span class="adm-tabs-days">
          <UiInput
            v-model="daysText"
            size="sm"
            inputmode="numeric"
            :disabled="!loaded"
            aria-label="多久算没看（天）"
            data-testid="admin-tabs-days"
            @enter="saveDays"
            @blur="saveDays"
          />
        </span>
        <template v-if="daysError" #under><p class="adm-tabs-error" role="alert">{{ daysError }}</p></template>
      </UiSetRow>
      <UiSetRow bare wrap divided title="每天自动收起" :sub="`每天一次，把超过 ${settings.idleDays} 天没看的收起来（只收起不关掉，在「收起来的」里能打开回来）。固定的、正在出声的、各窗口当前的和已经在分组里的从不动。`">
        <UiCheckbox :model-value="settings.autoStash" switch :disabled="!loaded" aria-label="每天自动收起很久没看的标签页" data-testid="admin-tabs-auto" @change="(on) => save({ autoStash: on })" />
      </UiSetRow>
      <UiSetRow bare wrap divided title="发给助手的地址" sub="点「让助手整理」或助手在对话里看清单时，每个标签页的地址发到什么程度。标题和站点总会发，页面内容和 Cookie 不发。">
        <template #under>
          <UiSegmented
            :model-value="settings.urls"
            :options="URL_OPTIONS"
            size="xs"
            aria-label="发给助手的地址"
            data-testid="admin-tabs-urls"
            @change="(value) => save({ urls: value === 'origin' ? 'origin' : 'redacted' })"
          />
        </template>
      </UiSetRow>
      <UiSetRow
        bare
        wrap
        divided
        title="允许助手查看全部标签页"
        sub="打开后，你在 omem 的对话里说“帮我理一下标签页”时，助手能读到所有普通窗口的标签页清单（标题、上面那一项设的地址、站点、多久没看，最多 300 个，不含无痕窗口），再把方案放进侧边栏。关着时只有你自己点「让助手整理」才发。助手不能直接动标签页。"
      >
        <UiCheckbox :model-value="settings.allowAssistant" switch :disabled="!loaded" aria-label="允许助手查看全部标签页" data-testid="admin-tabs-assistant" @change="(on) => save({ allowAssistant: on })" />
      </UiSetRow>
    </div>
  </section>
</template>

<style>
.adm-tabs-days {
  display: inline-block;
  width: 76px;
}
.adm-tabs-error {
  margin: 4px 0 0;
  color: var(--danger);
  font-size: 12px;
}
</style>
