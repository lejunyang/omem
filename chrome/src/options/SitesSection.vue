<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { siteUsage } from "../shared/bridge/bridge-view";
import { useBridgeState } from "../shared/bridge/use-bridge-state";
import UiBadge from "../shared/ui/feedback/UiBadge.vue";
import UiButton from "../shared/ui/controls/UiButton.vue";
import UiInput from "../shared/ui/controls/UiInput.vue";
import UiNotice from "../shared/ui/feedback/UiNotice.vue";
import UiSetRow from "../shared/ui/UiSetRow.vue";
import type { OmemContext } from "../sidepanel/use-omem";
import HostListEditor from "./HostListEditor.vue";
import type { AdminSettings } from "./use-admin-settings";

// 管理页「允许助手使用的站点」（设计稿 admin-sites-*，方案 docs/v2/adapters/browser-extension.md 第四节「站点名单」「审的是写请求」「本人在不在场」）。
// 站点名单只管页面操作。名单为空时，开启标签页清单权限也会登记（background/bridge/bridge-service.ts）。
// 这里照后台的状态说清楚现在是哪种（关着 / 已登记 / 连不上 omem），每个站点后面写最近用过几次（后台最近 50 条记录里的写请求判定）。
// 第二张卡是这台浏览器：在 omem 里叫什么（可改，改了重新登记）、怎么算在场、在场也要问的写请求链到 omem 的操作规则。
// 稿子里每个站点“能做什么”的下拉、“你不在时借这台浏览器的登录”开关、后台标签页上限都没有后台设置，这次不放。
const props = defineProps<{ settings: AdminSettings; omem: OmemContext }>();
const bridge = useBridgeState();
const { state } = bridge;

const usage = computed(() => siteUsage(props.settings.sites.value, state.value?.recent ?? []));
/** 每行旁边那一句：带星号的写明也包括域名本身（Chrome 的 match pattern 就是这样）；最近用过的写次数 */
function describe(pattern: string): string {
  const scope = pattern.startsWith("*.") ? `${pattern.slice(2)} 和它的所有子域名` : "只这一个主机";
  const used = usage.value[pattern];
  return used ? `${scope} · 最近 ${used} 次写请求` : scope;
}

const status = computed(() => {
  const value = state.value;
  if (!props.settings.loaded.value || !value) return { tone: "default" as const, text: "正在读取助手权限…" };
  if (!props.settings.sites.value.length) {
    const text = value.enabled
      ? "你已允许助手查看标签页清单。连上 omem 后，扩展仍会登记，助手可以提出整理方案。"
      : "添加站点后，助手才能读取或操作相应网页。查看标签页清单的权限在「标签页」里单独设置。";
    return { tone: "default" as const, text };
  }
  if (value.connected) return { tone: "ok" as const, text: `已登记到 omem，叫「${value.browser.name}」：助手可以在名单里的站点上用这台浏览器。` };
  if (value.error) return { tone: "warn" as const, text: `连不上 omem（${value.error}），扩展在自动重试。` };
  return { tone: "default" as const, text: "正在向 omem 登记。一直停在这里时，看看「omem 连接」里有没有连上并登录。" };
});

// 这台浏览器的名字：后台存在 omem.bridge.identity，改名走 omem-bridge:rename（改完重新登记）
const name = ref("");
const saving = ref(false);
const nameError = ref("");
const saved = ref(false);
watch(() => state.value?.browser.name, (value) => { if (value && !saving.value) name.value = value; }, { immediate: true });
const changed = computed(() => !!state.value && name.value.trim() !== state.value.browser.name);

async function rename(): Promise<void> {
  if (!changed.value || saving.value) return;
  saving.value = true;
  nameError.value = "";
  try {
    await bridge.run({ type: "omem-bridge:rename", name: name.value });
    saved.value = true;
    setTimeout(() => (saved.value = false), 1800);
  } catch (failure) {
    nameError.value = (failure as Error).message;
  } finally {
    saving.value = false;
  }
}

const rulesLink = computed(() => props.omem.webUrl("/settings?card=operation-rules"));
function openRules(): void {
  if (rulesLink.value) void chrome.tabs.create({ url: rulesLink.value }).catch(() => undefined);
}
</script>

<template>
  <section class="adm-card" aria-labelledby="adm-sites-title" data-testid="admin-sites">
    <h2 id="adm-sites-title">允许助手使用的站点<span class="ui-grow" /><UiBadge>{{ settings.sites.value.length }} 个</UiBadge></h2>
    <p class="adm-lead">助手可以用你在这些站点的登录读取页面、点击、填写和发请求。要打开名单外的站点，会先问你。</p>
    <UiNotice :tone="status.tone" :live="false" data-testid="admin-sites-status">{{ status.text }}</UiNotice>
    <HostListEditor
      :items="settings.sites.value"
      label="允许助手使用的站点"
      empty="名单为空，助手不能读取或操作网页。"
      :describe="describe"
      testid="admin-sites"
      @change="settings.setSites"
    />
  </section>
  <section class="adm-card" aria-labelledby="adm-browser-title" data-testid="admin-browser">
    <h2 id="adm-browser-title">这台浏览器和你在不在场</h2>
    <p class="adm-lead">写请求先按操作规则判断。没有匹配规则时，你在场就放行，不在场先问你。侧边栏「操作」页可以随时暂停。</p>
    <div>
      <UiSetRow bare wrap title="在 omem 里叫什么" sub="有几台浏览器在线时，你和助手靠这个名字分清是哪一台。">
        <template #under>
          <div class="adm-browser-name">
            <UiInput v-model="name" size="sm" class="adm-browser-input" aria-label="这台浏览器的名字" maxlength="160" data-testid="admin-browser-name" @enter="rename" />
            <UiButton size="sm" :disabled="!changed" :busy="saving" data-testid="admin-browser-rename" @click="rename">{{ saved ? "改好了" : "改名" }}</UiButton>
          </div>
          <p v-if="nameError" class="adm-none" role="alert">{{ nameError }}</p>
        </template>
      </UiSetRow>
      <UiSetRow bare wrap divided title="算“在场”" sub="最近一分钟有键鼠操作、没锁屏，被操作的是前台标签页，侧边栏开着。三条都满足才算；助手在后台标签页里做的事一律按不在场。">
        <UiBadge tone="outline">三条都满足</UiBadge>
      </UiSetRow>
      <UiSetRow bare wrap divided title="在场也要问的写请求" sub="在 omem 的操作规则里设（标了“在场也要问”的规则），这里只读。规则里写拒绝的，在不在场都拒绝。">
        <UiButton v-if="rulesLink" size="sm" icon="ext" data-testid="admin-rules-link" @click="openRules">去 omem 看</UiButton>
      </UiSetRow>
    </div>
  </section>
</template>

<style>
.adm-browser-name {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
  margin-top: 6px;
}
.adm-browser-input {
  flex: 1 1 220px;
  max-width: 360px;
}
</style>
