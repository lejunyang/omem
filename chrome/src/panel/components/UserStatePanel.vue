<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { confirmDialog } from "../../shared/ui/dialog";
import UiBadge from "../../shared/ui/feedback/UiBadge.vue";
import UiButton from "../../shared/ui/controls/UiButton.vue";
import UiCheckbox from "../../shared/ui/controls/UiCheckbox.vue";
import UiDot from "../../shared/ui/feedback/UiDot.vue";
import UiEmpty from "../../shared/ui/feedback/UiEmpty.vue";
import UiIcon from "../../shared/ui/icons/UiIcon.vue";
import UiInput from "../../shared/ui/controls/UiInput.vue";
import UiNotice from "../../shared/ui/feedback/UiNotice.vue";
import UiSegmented from "../../shared/ui/controls/UiSegmented.vue";
import type { UserStateContext } from "../../shared/user-state/use-user-state-context";
import { normalizeMatchPatterns, userStateProfileMatchesUrl, type UserStateApplyMode, type UserStateProfile } from "../../shared/user-state/user-state-profiles";
import { groupProfilesBySite, savedOn, sitePatternFor, storedKeyRows } from "../login-state-view";
import { whoTargets, whoWatchKey } from "../login-settings-view";
import LoginIdentityEditor from "./LoginIdentityEditor.vue";
import LoginKeepEditor from "./LoginKeepEditor.vue";

// DevTools 的「登录态」页（设计说明第 4 节、稿子 panel-login）：左边按站点分组列档案，右边编辑选中的那份。
// 档案的数据和动作都在 shared/user-state/use-user-state-context.ts（popup 的切换也用它），这里只管怎么摆。
// 第九期加了两样设定（只存这几项、怎么看出现在是谁，组件 LoginKeepEditor / LoginIdentityEditor）和“现在是谁”：
// 设定可以由助手提议、本人确认后保存，也可以在这里看和改；值任何时候不显示，只显示键名和长度。
const props = defineProps<{ context: UserStateContext; inspectedUrl: string; tabId: number; reloadTab: () => void }>();
const ctx = props.context;

/**
 * 刚做完的动作：出对应的提示（docs/v2/adapters/browser-extension.md 第九节验证时留给界面的两句话）。
 * 只管本人在这一页点的切换：助手经通道切换时后台自己刷新被操作的标签页，不出这条。
 */
const done = ref<{ kind: "applied"; name: string } | { kind: "disabled" } | null>(null);
/** 现在是谁：档案 id → 这个标签页里身份探针取到的账号名。取不到就没有这一项，界面上不显示 */
const who = ref<Record<string, string>>({});
const whoBusy = ref(false);
let whoSeq = 0;
const newPattern = ref("");
const patternError = ref("");
const busy = ref(false);

const selected = computed(() => ctx.selectedProfile.value);
const groups = computed(() => groupProfilesBySite(ctx.profiles.value));
const rows = computed(() => (selected.value ? storedKeyRows(selected.value) : []));
const applyModes: Array<{ value: UserStateApplyMode; label: string }> = [
  { value: "patch-only", label: "只覆盖这些键" },
  { value: "clear-then-apply", label: "先清空再覆盖" }
];

// 换了一份档案，上一份没加完的站点就不留了（“已切到”的提示在列表上方，跟着整页，不随选中的档案清掉）
watch(
  () => selected.value?.id,
  () => {
    newPattern.value = "";
    patternError.value = "";
  }
);

const activeProfile = computed(() => ctx.profiles.value.find((profile) => profile.enabled) ?? null);

/**
 * 取一次“现在是谁”：在用的那份和选中的那份（有身份探针、DevTools 检查的页面在档案的站点里）各问一次后台。
 * 取不到（没登录、接口变了、页面不在助手站点名单里）就不显示，不当成报错；后发起的一次盖掉先发起的。
 */
async function refreshWho(): Promise<void> {
  const seq = ++whoSeq;
  const targets = whoTargets(activeProfile.value, selected.value, props.inspectedUrl, userStateProfileMatchesUrl);
  if (props.tabId < 0 || !targets.length) {
    who.value = {};
    return;
  }
  whoBusy.value = true;
  const next: Record<string, string> = {};
  try {
    for (const profile of targets) {
      const reply = await ctx.probeIdentity(profile.id, props.tabId);
      if (reply.ok && reply.label) next[profile.id] = reply.label;
    }
  } finally {
    if (seq === whoSeq) {
      who.value = next;
      whoBusy.value = false;
    }
  }
}

// 打开页面、换选中的档案、在用的档案变了、探针改了、被检查的页面跳走了，都重取一次
watch(
  () => whoWatchKey(activeProfile.value, selected.value, props.inspectedUrl, props.tabId),
  () => void refreshWho(),
  { immediate: true }
);

function rowSub(profile: UserStateProfile): string {
  if (profile.enabled) return who.value[profile.id] ? `在用 · 现在是 ${who.value[profile.id]}` : "在用";
  const keys = storedKeyRows(profile).length;
  return keys ? `${keys} 项 · ${savedOn(profile.updatedAt)}` : "还没存登录";
}

function update(patch: Parameters<UserStateContext["updateProfile"]>[1]): void {
  if (selected.value) void ctx.updateProfile(selected.value.id, patch);
}

/** 新建一份并马上存下现在的登录：站点默认取被检查的页面，本人再在「用在」里改。 */
async function createFromCurrent(): Promise<void> {
  const pattern = sitePatternFor(props.inspectedUrl);
  if (pattern) ctx.profileDraftPatterns.value = [pattern];
  ctx.profileDraftPattern.value = "";
  await ctx.addProfile();
  if (pattern && selected.value) await ctx.captureProfile(selected.value.id);
}

function addPattern(): void {
  const value = newPattern.value.trim();
  if (!value || !selected.value) return;
  if (!normalizeMatchPatterns([value]).length) {
    patternError.value = "认不出这个站点。可以写 *.example.com、https://sso.example.com/* 这样的。";
    return;
  }
  patternError.value = "";
  newPattern.value = "";
  if (!selected.value.matchPatterns.includes(value)) update({ matchPatterns: [...selected.value.matchPatterns, value] });
}

function removePattern(pattern: string): void {
  if (selected.value) update({ matchPatterns: selected.value.matchPatterns.filter((item) => item !== pattern) });
}

async function apply(): Promise<void> {
  if (!selected.value || busy.value) return;
  busy.value = true;
  done.value = null;
  const id = selected.value.id;
  try {
    await ctx.applyProfile(id);
    // 后台应用成功后才把档案标成启用，按启用标记判断成没成
    const applied = ctx.profiles.value.find((profile) => profile.id === id);
    if (applied?.enabled) done.value = { kind: "applied", name: applied.name };
  } finally {
    busy.value = false;
  }
  void refreshWho();
}

async function disable(): Promise<void> {
  busy.value = true;
  done.value = null;
  try {
    await ctx.disableProfile();
    if (!ctx.profiles.value.some((profile) => profile.enabled)) done.value = { kind: "disabled" };
  } finally {
    busy.value = false;
  }
  void refreshWho();
}

async function capture(): Promise<void> {
  if (selected.value) await ctx.captureProfile(selected.value.id);
}

function reload(): void {
  props.reloadTab();
  done.value = null;
}

async function remove(): Promise<void> {
  const profile = selected.value;
  if (!profile) return;
  const ok = await confirmDialog(`删除档案“${profile.name}”？`, { message: "存下的 cookie 和存储会一起删掉，浏览器里现在的登录不受影响。", okText: "删除", danger: true });
  if (ok) await ctx.deleteProfile(profile.id);
}
</script>

<template>
  <section class="pn-page login-page" data-testid="user-state-panel">
    <header class="pn-bar">
      <strong>登录态</strong>
      <span class="ui-muted pn-bar-note ui-ellipsis">一份档案存一组 cookie 和存储，按站点应用到匹配的标签页；值只留在这个浏览器里</span>
      <span class="ui-grow" />
      <UiButton size="sm" icon="plus" data-testid="user-state-add-profile" @click="createFromCurrent">把现在的登录存成一份</UiButton>
    </header>

    <div v-if="!ctx.profiles.value.length" class="pn-empty-page">
      <UiEmpty icon="user" title="还没有登录态档案">
        先在这个标签页登录好，再点“把现在的登录存成一份”。以后切账号在 popup 里点一下就行。
      </UiEmpty>
      <p v-if="ctx.userStateMessage.value" class="pn-msg">{{ ctx.userStateMessage.value }}</p>
    </div>

    <div v-if="ctx.profiles.value.length && done" class="login-done">
      <UiNotice v-if="done.kind === 'applied'" tone="accent" data-testid="user-state-applied">
        已切到「{{ done.name }}」，已打开的页面刷新后生效。
        <template #actions>
          <UiButton size="xs" icon="refresh" data-testid="user-state-reload" @click="reload">刷新当前页</UiButton>
          <UiButton size="xs" variant="ghost" @click="done = null">知道了</UiButton>
        </template>
      </UiNotice>
      <UiNotice v-else data-testid="user-state-disabled">
        已停用。浏览器里留着现在的登录，不会自动换回原来的账号；要换，就应用另一份档案。
        <template #actions><UiButton size="xs" variant="ghost" @click="done = null">知道了</UiButton></template>
      </UiNotice>
    </div>

    <div v-if="ctx.profiles.value.length" class="pn-cols login-cols">
      <aside class="pn-pane login-list" aria-label="档案">
        <template v-for="group in groups" :key="group.site">
          <div class="pn-grp ui-ellipsis" :title="group.site">{{ group.site }}</div>
          <div
            v-for="profile in group.profiles"
            :key="profile.id"
            class="login-row"
            :class="{ 'is-on': selected?.id === profile.id }"
            role="button"
            tabindex="0"
            :aria-current="selected?.id === profile.id ? 'true' : undefined"
            data-testid="user-state-row"
            @click="ctx.selectedProfileId.value = profile.id"
            @keydown.enter.prevent="ctx.selectedProfileId.value = profile.id"
            @keydown.space.prevent="ctx.selectedProfileId.value = profile.id"
          >
            <UiIcon name="user" />
            <div class="login-row-main">
              <span class="ui-clamp2" :title="profile.name">{{ profile.name }}</span>
              <small class="ui-ellipsis">{{ rowSub(profile) }}</small>
            </div>
            <UiDot v-if="profile.enabled" tone="ok" label="在用" />
          </div>
        </template>
      </aside>

      <main v-if="selected" class="pn-pane pn-ed">
        <div class="pn-row login-head">
          <span class="login-name"><UiInput
            size="sm"
            :model-value="selected.name"
            aria-label="档案名字"
            data-testid="user-state-profile-name"
            @update:model-value="(name) => update({ name })"
          /></span>
          <UiBadge v-if="selected.enabled" tone="ok">在用</UiBadge>
          <span class="ui-grow" />
          <UiButton size="sm" data-testid="user-state-capture" title="把匹配的标签页里现在的 cookie 和存储存进这份档案" @click="capture">用现在的登录更新</UiButton>
          <UiButton
            v-if="selected.enabled"
            size="sm"
            :busy="busy"
            title="不再接管这些站点；浏览器里留着现在的登录"
            data-testid="user-state-disable"
            @click="disable"
          >停用</UiButton>
          <UiButton v-else size="sm" variant="accent" :busy="busy" data-testid="user-state-apply" @click="apply">应用到这个标签页</UiButton>
          <UiButton size="sm" variant="ghost" class="is-danger" data-testid="user-state-delete-profile" @click="remove">删除</UiButton>
        </div>
        <p v-if="selected.enabled" class="pn-help login-disable-help" data-testid="user-state-disable-help">
          停用只是不再接管：浏览器里留着现在的登录，不会自动换回原来的账号。
        </p>

        <div v-if="who[selected.id]" class="pn-row login-who" data-testid="login-who">
          <UiIcon name="user" />
          <span class="ui-ellipsis">这个标签页现在登录的是 <b :title="who[selected.id]">{{ who[selected.id] }}</b></span>
          <UiButton size="xs" variant="ghost" icon="refresh" label="再取一次现在是谁" :busy="whoBusy" data-testid="login-who-refresh" @click="refreshWho" />
        </div>

        <p v-if="ctx.userStateMessage.value && !done" class="pn-msg" data-testid="user-state-message">{{ ctx.userStateMessage.value }}</p>

        <div class="login-two">
          <div class="pn-col">
            <span class="pn-lbl">用在</span>
            <div class="login-chips">
              <span v-for="pattern in selected.matchPatterns" :key="pattern" class="login-chip">
                <span class="ui-ellipsis" :title="pattern">{{ pattern }}</span>
                <button type="button" :aria-label="`不用在 ${pattern}`" @click="removePattern(pattern)"><UiIcon name="x" size="xs" /></button>
              </span>
              <span class="login-chip-input"><UiInput
                size="sm"
                :model-value="newPattern"
                placeholder="+ 站点，回车加上"
                aria-label="加一个站点"
                data-testid="user-state-pattern-input"
                @update:model-value="(value) => (newPattern = value)"
                @enter="addPattern"
              /></span>
            </div>
            <p v-if="patternError" class="pn-msg is-error" role="alert">{{ patternError }}</p>

            <span class="pn-lbl">接管</span>
            <div class="pn-row">
              <UiCheckbox :model-value="selected.controls.cookie" data-testid="user-state-cookie-control" @change="(on) => update({ controls: { cookie: on } })">cookie</UiCheckbox>
              <UiCheckbox :model-value="selected.controls.webStorage" data-testid="user-state-storage-control" @change="(on) => update({ controls: { webStorage: on } })">
                localStorage 和 sessionStorage
              </UiCheckbox>
            </div>
            <p class="pn-help">存储默认不接管；勾上以后会在页面里注入一段脚本，跟着页面写存储的动作一起更新档案。</p>

            <span class="pn-lbl">应用时</span>
            <UiSegmented
              :model-value="selected.applyMode"
              :options="applyModes"
              aria-label="应用时"
              data-testid="user-state-apply-mode"
              @change="(applyMode) => update({ applyMode: applyMode as UserStateApplyMode })"
            />
            <p class="pn-help">
              <template v-if="selected.applyMode === 'patch-only'">只写档案里有的那些键，站点上别的 cookie 和存储不动。</template>
              <template v-else>先清掉这些站点的 cookie 和存储，再写入档案里的：换账号换得干净，没存进档案的设置也会没了。</template>
            </p>
          </div>

          <div class="pn-col">
            <div class="pn-row">
              <span class="pn-lbl">存了什么</span>
              <span class="ui-grow" />
              <span class="ui-muted pn-small">值只显示长度</span>
            </div>
            <table v-if="rows.length" class="pn-kvt" data-testid="user-state-keys">
              <colgroup><col style="width: 44%" /><col /><col style="width: 70px" /></colgroup>
              <tbody>
                <tr v-for="row in rows" :key="`${row.kind}:${row.where}:${row.name}`">
                  <td class="is-mono" :title="`${row.name} · ${row.where}`">{{ row.name }}</td>
                  <td>
                    <UiBadge size="sm">{{ row.kind }}</UiBadge>
                    <UiBadge v-if="row.httpOnly" size="sm" tone="outline">HttpOnly</UiBadge>
                  </td>
                  <td class="is-mono ui-muted">•••• {{ row.length }}</td>
                </tr>
              </tbody>
            </table>
            <p v-else class="pn-help">还没存东西。在这个标签页登录好以后点“用现在的登录更新”。</p>
          </div>
        </div>

        <div class="login-two login-settings">
          <LoginKeepEditor :profile="selected" :context="ctx" :tab-id="props.tabId" :inspected-url="props.inspectedUrl" />
          <LoginIdentityEditor :profile="selected" :context="ctx" :tab-id="props.tabId" @saved="refreshWho" />
        </div>
      </main>
    </div>
  </section>
</template>
