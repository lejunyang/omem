<script setup lang="ts">
import { computed, ref } from "vue";
import { get, put } from "../../../api";
import { loadSpaces, state, toast } from "../../../store";
import { accessKey, settingsKey } from "../../../lib/caps";
import { useSettings } from "../lib/ctx";
import AgentAccountsAdmin from "../../agent/components/AgentAccountsAdmin.vue";
import MembersSettings from "../../members/components/MembersSettings.vue";
import SetCard from "../components/SetCard.vue";
import SetRow from "../components/SetRow.vue";
import UiCheckbox from "../../../ui/UiCheckbox.vue";
import UiSelect from "../../../ui/UiSelect.vue";

/** 设置 → 渠道与协作 → 成员: who can log in and how, everyone's roles and spaces, and the members' own AI accounts. */
const { config, profiles, saveConfig } = useSettings();
const names = computed(() => Object.fromEntries(profiles.value.map((p) => [p.id, p.name ?? p.id])));
const savingVisibility = ref(false);
async function saveVisibility(enabled: boolean, refresh: () => Promise<void>) {
  if (savingVisibility.value || !settingsKey("members.ownerSeesPersonal").edit) return;
  savingVisibility.value = true;
  try {
    const saved = await saveConfig({ members: { ownerSeesPersonal: enabled } },
      enabled ? "已允许查看成员的个人空间" : "已关闭成员个人空间的查看权限");
    if (!saved) return;
    if (!enabled) state.trail = [];
    const [me] = await Promise.all([get<typeof state.me>("/api/me"), loadSpaces(), refresh()]);
    state.me = me;
  } catch {
    toast("设置已保存，刷新页面后查看新的空间列表", "error");
  } finally {
    savingVisibility.value = false;
  }
}
async function saveNavigation(hidden: boolean) {
  if (savingVisibility.value || !settingsKey("members.hideMemberPersonalSpaces").edit) return;
  savingVisibility.value = true;
  try {
    const saved = await saveConfig({ members: { hideMemberPersonalSpaces: hidden } },
      hidden ? "已在空间选择和记忆页隐藏成员的个人空间" : "已显示有权查看的个人空间");
    if (saved) await loadSpaces();
  } catch {
    toast("设置已保存，刷新页面后查看新的空间列表", "error");
  } finally {
    savingVisibility.value = false;
  }
}
async function saveIsolation(mode: "prefer" | "require") {
  if (!config.value) return;
  await saveConfig({ agents: { ...config.value.agents, accountIsolation: mode } }, mode === "require" ? "成员的运行不能隔离时不再启动" : "成员的运行不能隔离时照常运行并记一笔");
}
/** Background work in a member's personal space (agents.members.spaceWork, src/kernel/agent/accounts/space-payer.ts). */
const spaceWork = computed(() => config.value?.agents?.members?.spaceWork ?? { own: true, ownerBelow: 70 });
async function saveSpaceWork(patch: { own?: boolean; ownerBelow?: number }, note: string) {
  if (!config.value) return;
  if (!settingsKey("agents.members").edit) return;
  const members = config.value.agents.members ?? { order: [], login: "meanwhile" };
  await saveConfig({ agents: { ...config.value.agents, members: { ...members, spaceWork: { ...spaceWork.value, ...patch } } } }, note);
}
/**
 * 全库 for memories, Wiki, definitions and materials (`members.librarySpace`, src/kernel/proposals/library-target.ts):
 * a shared space every active member reads. Only whoever manages the settings picks it; the space it was
 * before keeps its readers, and the answer says how many (`formerLibrary`).
 */
const canPickLibrary = computed(() => settingsKey("members.librarySpace").edit);
const librarySpaces = computed(() => [{ value: "", label: "不指定", hint: "记忆、Wiki、口径和材料不能提到全库" },
  ...state.spaces.filter((s) => s.kind !== "personal" && s.kind !== "worktree").map((s) => ({ value: s.id, label: s.name, hint: s.id }))]);
const savingLibrary = ref(false);
async function saveLibrary(id: string) {
  if (!canPickLibrary.value || savingLibrary.value || (config.value?.members?.librarySpace ?? "") === id) return;
  savingLibrary.value = true;
  try {
    const name = state.spaces.find((s) => s.id === id)?.name ?? id;
    const saved = await saveConfig({ members: { librarySpace: id || null } }, id ? `全库改为「${name}」，全体成员都能读它` : "不再指定全库");
    const former = (saved as { formerLibrary?: { name: string; readers: number } } | null)?.formerLibrary;
    if (former?.readers) toast(`旧空间「${former.name}」还有 ${former.readers} 个读者，没有自动收回；要收回到那个空间的成员里去掉`, "info");
  } finally {
    savingLibrary.value = false;
  }
}
/**
 * Background runs on a member's behalf (精读、归档、跟进、沉淀、复核) first use the shared backend the owner set for the
 * role (`agents.members.backgroundShared`, src/kernel/agent/accounts/member-run-ai.ts). Saved through the members'
 * AI endpoint with the whole object it returns, so the order and login settings stay as they are.
 */
const backgroundShared = computed(() => config.value?.agents?.members?.backgroundShared !== false);
const savingShared = ref(false);
async function saveBackgroundShared(on: boolean) {
  if (!settingsKey("agents.members").edit || savingShared.value || !config.value) return;
  savingShared.value = true;
  try {
    const current = await get<Record<string, unknown>>("/api/agent-accounts/members");
    config.value.agents.members = await put("/api/agent-accounts/members", { ...current, backgroundShared: on });
    toast(on ? "成员名下的后台任务先用共享后端" : "成员名下的后台任务先用成员自己的登录", "ok");
  } catch (e) {
    toast((e as Error).message, "error");
  } finally {
    savingShared.value = false;
  }
}
function saveOwnerBelow(raw: string) {
  const n = Number(raw);
  const v = Number.isFinite(n) && raw.trim() !== "" ? Math.max(0, Math.min(100, Math.round(n))) : 70;
  void saveSpaceWork({ ownerBelow: v }, v === 0 ? "成员空间里的后台任务不再用你的额度（指定了 AI 的除外）" : `你的额度用到 ${v}% 以下时，成员空间里的后台任务也可以用`);
}
</script>

<template>
  <MembersSettings :key="accessKey()">
    <template #after-members="{ refresh }">
      <SetCard v-if="config?.auth && !settingsKey('auth').edit" title="登录设置" :keys="['auth']">
        <SetRow label="多人登录">{{ config.auth.enabled ? "已开启" : "已关闭" }}</SetRow>
      </SetCard>
      <SetCard v-if="config?.members?.ownerSeesPersonal !== undefined" id="set-member-privacy" title="个人空间" :keys="['members.ownerSeesPersonal']">
        <template #help>成员仍能使用自己的个人空间，共享空间的权限保持原样。</template>
        <SetRow label="隐藏其他成员的个人空间" :keys="['members.hideMemberPersonalSpaces']" :off="!config.members.ownerSeesPersonal"
          :hint="config.members.ownerSeesPersonal ? '在左上角空间选择和记忆页隐藏。你仍可打开引用，助手的检索范围不变。' : '查看权限已关闭，成员的个人空间始终隐藏。'">
          <UiCheckbox :model-value="config.members.hideMemberPersonalSpaces" :disabled="savingVisibility || !config.members.ownerSeesPersonal" switch
            aria-label="隐藏其他成员的个人空间" @change="saveNavigation" />
        </SetRow>
        <SetRow label="我可以查看成员的个人空间" hint="关掉后，你和你的助手只能看自己的个人空间和共享空间。全库回扫会暂停，没记录读取范围的旧运行也会隐藏。">
          <UiCheckbox :model-value="config.members.ownerSeesPersonal" :disabled="savingVisibility" switch
            aria-label="我可以查看成员的个人空间" @change="(v: boolean) => saveVisibility(v, refresh)" />
        </SetRow>
      </SetCard>
      <SetCard v-if="config?.members" id="set-member-library" title="全库" :keys="['members.librarySpace']">
        <template #help>指定一个共享空间作为记忆、Wiki、口径和材料的全库：全体成员都能读它，团队空间里的内容可以提到这里，由能管理设置的人决定。技能的全库另算。</template>
        <SetRow label="全库对应的共享空间" :hint="canPickLibrary ? '换成别的空间时，旧空间的读者不会自动收回' : '只有能管理设置的人可以改'">
          <UiSelect :model-value="config.members.librarySpace ?? ''" size="sm" width="220px" :options="librarySpaces" :disabled="!canPickLibrary || savingLibrary"
            aria-label="全库对应的共享空间" @update:model-value="(v: string) => saveLibrary(v)" />
        </SetRow>
      </SetCard>
      <AgentAccountsAdmin v-if="state.me?.role === 'owner'" :names="names" @policies="(v) => config && (config.agents.accounts = v)" @mode="saveIsolation" />
      <SetCard v-if="config?.agents?.members" id="set-member-space-work" title="成员的后台任务" :keys="['agents.members']">
        <template #help>精读、整理、沉淀、复核这类没人等着的任务，替成员做时先用谁的 AI。成员名下的任务默认先用你给后台角色配的共享后端，缺密钥、暂停或排不上时才找成员自己的登录。你在某个成员的个人空间里跑的任务算是替他做的：打开第二项后先用他自己登录的 AI 账号或豆包授权，他没有能用的才用你的，只在这次任务读的空间他都能看时这样做。谁出额度不改变这次任务能读写的范围。</template>
        <SetRow label="成员名下的后台任务先用后台角色指定的共享后端" hint="关掉后先用成员自己的登录。">
          <UiCheckbox :model-value="backgroundShared" :disabled="savingShared" switch aria-label="成员名下的后台任务先用后台角色指定的共享后端" @change="(v: boolean) => saveBackgroundShared(v)" />
        </SetRow>
        <SetRow label="成员空间里的后台任务先用成员自己的 AI 账号">
          <UiCheckbox :model-value="spaceWork.own" switch aria-label="成员空间里的后台任务先用成员自己的 AI 账号" @change="(v: boolean) => saveSpaceWork({ own: v }, v ? '成员空间里的后台任务先用成员自己的账号' : '成员空间里的后台任务照旧用你的账号')" />
        </SetRow>
        <SetRow v-if="spaceWork.own" label="你的额度用到多少以下时也可以用你的" hint="0–100%。看你这个后端各个额度窗口里用得最多的那个；读不到额度的不用。给角色或这次任务指定了 AI 时不受这条限制；API key 和豆包 OpenAPI 这类不按人算额度的后端照常可用">
          <span class="row num-row">
            <input class="input set-num" type="number" inputmode="numeric" min="0" max="100" aria-label="你的额度用到多少以下时也可以用你的" :value="spaceWork.ownerBelow" @change="saveOwnerBelow(($event.target as HTMLInputElement).value)" />
            <span class="muted small">%</span>
          </span>
        </SetRow>
      </SetCard>
    </template>
  </MembersSettings>
</template>

<style scoped>
.num-row {
  gap: 6px;
  align-items: center;
}
</style>
