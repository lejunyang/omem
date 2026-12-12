<script setup lang="ts">
import { reactive, ref, watch } from "vue";
import UiButton from "../../shared/ui/controls/UiButton.vue";
import UiIcon from "../../shared/ui/icons/UiIcon.vue";
import UiInput from "../../shared/ui/controls/UiInput.vue";
import UiNotice from "../../shared/ui/feedback/UiNotice.vue";
import type { UserStateContext } from "../../shared/user-state/use-user-state-context";
import { userStateProfileMatchesUrl, type UserStateProfile } from "../../shared/user-state/user-state-profiles";
import type { LoginKeep } from "../../../../src/adapters/remote/bridge/browser-login-contract.ts";
import LoginKeyPicker from "./LoginKeyPicker.vue";
import { openAssistantSites } from "../login-links";
import {
  KEEP_AREAS,
  addKeepName,
  configureErrorText,
  mentionsAssistantSites,
  pickRowsFromPage,
  pickRowsFromProfile,
  removeKeepName,
  selectionFromKeep,
  type KeepArea,
  type PickRow
} from "../login-settings-view";

/**
 * 档案详情里的“只存这几项”（档案的 keep）：
 * - 没有设定：存整份，给“只存选中的几项”的入口，列出这一页现在有的键名让本人勾；
 * - 有设定：三组标签，可增删，可从这一页改选，可改回存整份。
 * 保存走后台 omem-user-state:configure（和助手提议后保存的是同一条路）。后台保存时马上按清单裁掉档案里已存的值
 * （user-state-service 的 configureProfile → restrictUserStateProfile），界面上的说明照这个写。
 * “改回存整份”只能走本地写入：configure 要求必须给 keep。
 */
const props = defineProps<{ profile: UserStateProfile; context: UserStateContext; tabId: number; inspectedUrl: string }>();
const ctx = props.context;

const mode = ref<"view" | "pick">("view");
const rows = ref<PickRow[]>([]);
const initial = ref(new Set<string>());
/** 勾选框上方那句：这一页读不到时，说明列的是档案里已有的 */
const note = ref("");
const noteSites = ref(false);
const loading = ref(false);
const busy = ref(false);
const error = ref("");
const errorSites = ref(false);
const saved = ref<"" | "kept" | "whole">("");
const drafts = reactive<Record<KeepArea, string>>({ cookies: "", localStorage: "", sessionStorage: "" });

// 换了一份档案：收起勾选框，清掉上一份的提示
watch(
  () => props.profile.id,
  () => {
    mode.value = "view";
    error.value = "";
    saved.value = "";
    note.value = "";
  }
);

async function openPicker(): Promise<void> {
  loading.value = true;
  error.value = "";
  saved.value = "";
  note.value = "";
  noteSites.value = false;
  try {
    // DevTools 检查的页面不在档案的站点里时，现取的键名和这份档案无关，直接退回档案里已有的
    const onSite = !props.inspectedUrl || userStateProfileMatchesUrl(props.profile, props.inspectedUrl);
    const reply = onSite && props.tabId >= 0 ? await ctx.inspectTab(props.tabId) : null;
    if (reply?.ok) {
      rows.value = pickRowsFromPage(reply.state, props.profile.keep);
    } else {
      rows.value = pickRowsFromProfile(props.profile);
      if (!onSite) note.value = "DevTools 正在检查的页面不在这份档案的站点里，列的是档案里已有的键。";
      else {
        // 后台读不到的原因只有一种说法（不在助手站点名单里、无痕窗口、没有地址），这里说成人话
        note.value = "当前页面读不到（它不在「允许助手使用的站点」里，或是无痕窗口），列的是档案里已有的键。";
        noteSites.value = true;
      }
    }
    initial.value = selectionFromKeep(props.profile.keep);
    mode.value = "pick";
  } finally {
    loading.value = false;
  }
}

async function save(keep: LoginKeep): Promise<boolean> {
  busy.value = true;
  error.value = "";
  saved.value = "";
  try {
    const profile = props.profile;
    const result = await ctx.configureProfile({
      profile: profile.id,
      sites: [...profile.matchPatterns],
      keep,
      ...(profile.identity ? { identity: profile.identity } : {})
    });
    if (!result.ok) {
      error.value = configureErrorText(result.error);
      errorSites.value = mentionsAssistantSites(error.value);
      return false;
    }
    saved.value = "kept";
    mode.value = "view";
    return true;
  } finally {
    busy.value = false;
  }
}

async function addName(area: KeepArea): Promise<void> {
  if (!props.profile.keep) return;
  const next = addKeepName(props.profile.keep, area, drafts[area]);
  drafts[area] = "";
  if (next) await save(next);
}

async function removeName(area: KeepArea, name: string): Promise<void> {
  if (props.profile.keep) await save(removeKeepName(props.profile.keep, area, name));
}

async function backToWhole(): Promise<void> {
  error.value = "";
  await ctx.updateProfile(props.profile.id, { keep: undefined });
  saved.value = "whole";
}
</script>

<template>
  <div class="pn-col login-keep" data-testid="login-keep">
    <div class="pn-row">
      <span class="pn-lbl">只存这几项</span>
      <span class="ui-grow" />
      <span v-if="!props.profile.keep && mode === 'view'" class="ui-muted pn-small" data-testid="login-keep-whole">存整份</span>
    </div>

    <template v-if="mode === 'pick'">
      <p v-if="note" class="pn-help" data-testid="login-keep-note">
        {{ note }}
        <button v-if="noteSites" type="button" class="login-link" @click="openAssistantSites">去管理站点名单</button>
      </p>
      <LoginKeyPicker :rows="rows" :initial="initial" :busy="busy" @save="save" @cancel="mode = 'view'" />
    </template>

    <template v-else-if="!props.profile.keep">
      <p class="pn-help">现在存和切的是这些站点的全部 cookie{{ props.profile.controls.webStorage ? "和存储" : "" }}。只想管登录要用的几项，就挑出来。</p>
      <div class="pn-row">
        <UiButton size="sm" icon="check" :busy="loading" data-testid="login-keep-pick" @click="openPicker">只存选中的几项</UiButton>
      </div>
    </template>

    <template v-else>
      <div v-for="{ area, label } in KEEP_AREAS" :key="area" class="login-keep-area" :data-testid="`login-keep-${area}`">
        <span class="login-keep-kind">{{ label }}</span>
        <div class="login-chips">
          <span v-for="name in props.profile.keep[area]" :key="name" class="login-chip is-key">
            <span class="ui-ellipsis" :title="name">{{ name }}</span>
            <button type="button" :aria-label="`不再存 ${name}`" :disabled="busy" @click="removeName(area, name)"><UiIcon name="x" size="xs" /></button>
          </span>
          <span v-if="!props.profile.keep[area].length" class="ui-muted pn-small">不存</span>
          <span class="login-chip-input is-key"><UiInput
            size="sm"
            mono
            :model-value="drafts[area]"
            :placeholder="`+ ${label} 键名`"
            :aria-label="`加一个 ${label} 键名`"
            :data-testid="`login-keep-input-${area}`"
            @update:model-value="(value) => (drafts[area] = value)"
            @enter="addName(area)"
          /></span>
        </div>
      </div>
      <div class="pn-row">
        <UiButton size="sm" :busy="loading" data-testid="login-keep-repick" @click="openPicker">从这一页改选</UiButton>
        <UiButton size="sm" variant="ghost" :disabled="busy" data-testid="login-keep-reset" @click="backToWhole">改回存整份</UiButton>
      </div>
      <p class="pn-help">
        存、切和在用时的自动更新都只管这些键。接管 cookie 和存储跟着清单走：某一类一项没有，就不接管那一类。
      </p>
    </template>

    <UiNotice v-if="saved === 'kept'" tone="ok" data-testid="login-keep-saved">
      已保存。档案里已存的、不在清单里的值已经删掉；清单里新加的键，下次“用现在的登录更新”时才有值。
    </UiNotice>
    <UiNotice v-else-if="saved === 'whole'" data-testid="login-keep-whole-saved">
      改回存整份了。下次“用现在的登录更新”时存下全部；之前按清单删掉的值不会回来。
    </UiNotice>
    <p v-if="error" class="pn-msg is-error" role="alert" data-testid="login-keep-error">
      {{ error }}
      <button v-if="errorSites" type="button" class="login-link" @click="openAssistantSites">去管理站点名单</button>
    </p>
  </div>
</template>
