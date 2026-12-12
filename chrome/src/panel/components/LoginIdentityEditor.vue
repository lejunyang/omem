<script setup lang="ts">
import { computed, reactive, ref, watch } from "vue";
import { loadAssistantSites } from "../../shared/bridge/assistant-sites";
import UiButton from "../../shared/ui/controls/UiButton.vue";
import UiInput from "../../shared/ui/controls/UiInput.vue";
import type { UserStateContext } from "../../shared/user-state/use-user-state-context";
import type { UserStateProfile } from "../../shared/user-state/user-state-profiles";
import { emptyKeep, configureErrorText, identityFromDraft, identityProblem, mentionsAssistantSites, tryIdentityDraft, type IdentityDraft, type IdentityProblem } from "../login-settings-view";
import { validateUserStateSettings, type LoginIdentity } from "../../shared/user-state/user-state-settings";
import { openAssistantSites } from "../login-links";

/**
 * 档案详情里的“怎么看出现在是谁”（档案的 identity）：一个同源的只读接口 + 响应里的一个字段路径 + 可选的说明。
 * 保存：有 keep 的档案走后台 configure（同一份校验）；还没有 keep 的档案 configure 表达不了（它必须带 keep），
 * 先用同一个 validateUserStateSettings 校验，再本地写进档案。
 * 清掉探针时显式传 identity: null（configure 省略 identity 是保留原探针）。
 * “试一下”只试不存：表单里的草稿过一遍本地校验后带在 omem-user-state:identity 里，后台用它取一次、不保存。
 */
const props = defineProps<{ profile: UserStateProfile; context: UserStateContext; tabId: number }>();
const emit = defineEmits<{ saved: [] }>();
const ctx = props.context;

const draft = reactive<IdentityDraft>({ url: "", path: "", label: "" });
const problem = ref<IdentityProblem | null>(null);
const serverError = ref("");
const serverSites = ref(false);
const busy = ref(false);
const trying = ref(false);
const tryResult = ref<{ ok: boolean; text: string } | null>(null);

function fromProfile(identity: LoginIdentity | undefined): void {
  draft.url = identity?.url ?? "";
  draft.path = identity?.path ?? "";
  draft.label = identity?.label ?? "";
}

const draftIdentity = (): LoginIdentity => identityFromDraft(draft);

const saved = computed(() => props.profile.identity);
const dirty = computed(() => {
  const now = draftIdentity();
  const was = saved.value;
  if (!was) return !!(now.url || now.path || now.label);
  return now.url !== was.url || now.path !== was.path || (now.label ?? "") !== (was.label ?? "");
});
/** 两个必填都空着：不算一份探针，保存按钮不亮 */
const blank = computed(() => !draft.url.trim() && !draft.path.trim());
const placeholderUrl = computed(() => {
  const site = props.profile.matchPatterns[0] ?? "";
  const match = /^(https?):\/\/([^/*]+)/.exec(site);
  return match ? `${match[1]}://${match[2]}/api/me` : "https://shop.example.test/api/me";
});

// 换档案、或者别处（助手）改了这份档案的探针：没改动的草稿跟着换
watch(
  () => props.profile.id,
  () => {
    fromProfile(props.profile.identity);
    problem.value = null;
    serverError.value = "";
    tryResult.value = null;
  },
  { immediate: true }
);
// 草稿和改之前的探针一样（本人没在改）才跟着换；正在改的不覆盖
watch(saved, (value, old) => {
  if (busy.value || JSON.stringify(value ?? null) === JSON.stringify(old ?? null)) return;
  const now = draftIdentity();
  const untouched = old ? now.url === old.url && now.path === old.path && (now.label ?? "") === (old.label ?? "") : !now.url && !now.path && !now.label;
  if (untouched) fromProfile(value);
});

async function write(identity: LoginIdentity | undefined): Promise<boolean> {
  const profile = props.profile;
  serverError.value = "";
  serverSites.value = false;
  if (profile.keep) {
    const result = await ctx.configureProfile({ profile: profile.id, sites: [...profile.matchPatterns], keep: profile.keep, identity: identity ?? null });
    if (!result.ok) {
      serverError.value = configureErrorText(result.error);
      serverSites.value = mentionsAssistantSites(serverError.value);
      return false;
    }
    return true;
  }
  if (identity) {
    try {
      // 和后台 configure 同一份校验（站点规则、同源、助手站点名单），只是 keep 用空的占位：这份档案仍存整份
      validateUserStateSettings({ profile: profile.id, sites: [...profile.matchPatterns], keep: emptyKeep(), identity }, await loadAssistantSites(chrome.storage.local));
    } catch (error) {
      serverError.value = configureErrorText(error instanceof Error ? error.message : String(error));
      serverSites.value = mentionsAssistantSites(serverError.value);
      return false;
    }
  }
  await ctx.updateProfile(profile.id, { identity });
  return true;
}

async function save(): Promise<boolean> {
  tryResult.value = null;
  const identity = draftIdentity();
  problem.value = identityProblem(draft, props.profile.matchPatterns, await loadAssistantSites(chrome.storage.local));
  if (problem.value) return false;
  busy.value = true;
  try {
    const ok = await write(identity);
    if (ok) {
      fromProfile(identity);
      emit("saved");
    }
    return ok;
  } finally {
    busy.value = false;
  }
}

async function clear(): Promise<void> {
  busy.value = true;
  problem.value = null;
  tryResult.value = null;
  try {
    if (await write(undefined)) {
      fromProfile(undefined);
      emit("saved");
    }
  } finally {
    busy.value = false;
  }
}

/** 试一下：拿表单里的草稿去取一次，不保存；有没保存的修改时结果旁提示“还没保存” */
async function tryIt(): Promise<void> {
  trying.value = true;
  tryResult.value = null;
  serverError.value = "";
  problem.value = null;
  try {
    const outcome = await tryIdentityDraft(draft, props.profile.matchPatterns, await loadAssistantSites(chrome.storage.local), (identity) =>
      ctx.probeIdentity(props.profile.id, props.tabId, identity)
    );
    if ("problem" in outcome) problem.value = outcome.problem;
    else tryResult.value = outcome.result;
  } finally {
    trying.value = false;
  }
}

const fieldError = (field: IdentityProblem["field"]) => (problem.value?.field === field ? problem.value.message : "");
</script>

<template>
  <div class="pn-col login-identity" data-testid="login-identity">
    <span class="pn-lbl">怎么看出现在是谁</span>
    <p class="pn-help">填这个站点上一个只读接口，和响应里账号名所在的字段。扩展在这个标签页里 GET 一次，只取这一个字段显示出来。</p>

    <label class="login-field">
      <span>接口地址</span>
      <UiInput
        size="sm"
        mono
        :model-value="draft.url"
        :placeholder="placeholderUrl"
        aria-label="接口地址"
        data-testid="login-identity-url"
        @update:model-value="(value) => (draft.url = value)"
        @enter="save"
      />
    </label>
    <p v-if="fieldError('url')" class="pn-msg is-error" role="alert" data-testid="login-identity-problem">
      {{ fieldError("url") }}
      <button v-if="problem?.sites" type="button" class="login-link" data-testid="login-identity-sites-link" @click="openAssistantSites">去管理站点名单</button>
    </p>

    <label class="login-field">
      <span>字段路径</span>
      <UiInput
        size="sm"
        mono
        :model-value="draft.path"
        placeholder="$.data.user.name"
        aria-label="字段路径"
        data-testid="login-identity-path"
        @update:model-value="(value) => (draft.path = value)"
        @enter="save"
      />
    </label>
    <p class="pn-help login-path-help">例：<code>$.data.user.name</code>，数组写 <code>$.items[0].name</code>，键名里有点或空格写 <code>$["user.name"]</code>。开头的 <code>$.</code> 可以不写。</p>
    <p v-if="fieldError('path')" class="pn-msg is-error" role="alert" data-testid="login-identity-problem">{{ fieldError("path") }}</p>

    <label class="login-field">
      <span>说明 <small class="ui-muted">可不填</small></span>
      <UiInput
        size="sm"
        :model-value="draft.label"
        placeholder="例如：测试账号 A 的工号"
        aria-label="说明"
        data-testid="login-identity-label"
        @update:model-value="(value) => (draft.label = value)"
        @enter="save"
      />
    </label>
    <p v-if="fieldError('label')" class="pn-msg is-error" role="alert">{{ fieldError("label") }}</p>

    <div class="pn-row">
      <UiButton size="sm" variant="accent" :busy="busy" :disabled="!dirty || blank" data-testid="login-identity-save" @click="save">保存</UiButton>
      <UiButton size="sm" icon="play" :busy="trying" :disabled="blank || busy" data-testid="login-identity-try" @click="tryIt">试一下</UiButton>
      <UiButton v-if="saved" size="sm" variant="ghost" :disabled="busy" data-testid="login-identity-clear" @click="clear">不用了</UiButton>
    </div>
    <p v-if="tryResult" class="pn-msg" :class="{ 'is-error': !tryResult.ok, 'is-ok': tryResult.ok }" data-testid="login-identity-result">
      {{ tryResult.text }}
      <small v-if="dirty" class="ui-muted" data-testid="login-identity-unsaved">· 还没保存</small>
    </p>
    <p v-if="serverError" class="pn-msg is-error" role="alert" data-testid="login-identity-error">
      {{ serverError }}
      <button v-if="serverSites" type="button" class="login-link" @click="openAssistantSites">去管理站点名单</button>
    </p>
  </div>
</template>
