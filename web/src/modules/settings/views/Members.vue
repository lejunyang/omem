<script setup lang="ts">
import { computed, ref } from "vue";
import { get } from "../../../api";
import { loadSpaces, state, toast } from "../../../store";
import { useSettings } from "../lib/ctx";
import AgentAccountsAdmin from "../../agent/components/AgentAccountsAdmin.vue";
import MembersSettings from "../../members/components/MembersSettings.vue";
import SetCard from "../components/SetCard.vue";
import SetRow from "../components/SetRow.vue";
import UiCheckbox from "../../../ui/UiCheckbox.vue";

/** 设置 → 渠道与协作 → 成员: who can log in and how, everyone's roles and spaces, and the members' own AI accounts. */
const { config, profiles, saveConfig } = useSettings();
const names = computed(() => Object.fromEntries(profiles.value.map((p) => [p.id, p.name ?? p.id])));
const savingVisibility = ref(false);
async function saveVisibility(enabled: boolean, refresh: () => Promise<void>) {
  if (savingVisibility.value) return;
  savingVisibility.value = true;
  try {
    const saved = await saveConfig({ members: { ownerSeesPersonal: enabled } },
      enabled ? "已显示成员的个人空间" : "已隐藏成员的个人空间");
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
async function saveIsolation(mode: "prefer" | "require") {
  if (!config.value) return;
  await saveConfig({ agents: { ...config.value.agents, accountIsolation: mode } }, mode === "require" ? "成员的运行不能隔离时不再启动" : "成员的运行不能隔离时照常运行并记一笔");
}
/** Background work in a member's personal space (agents.members.spaceWork, src/kernel/agent/accounts/space-payer.ts). */
const spaceWork = computed(() => config.value?.agents?.members?.spaceWork ?? { own: true, ownerBelow: 70 });
async function saveSpaceWork(patch: { own?: boolean; ownerBelow?: number }, note: string) {
  if (!config.value) return;
  const members = config.value.agents.members ?? { order: [], login: "meanwhile" };
  await saveConfig({ agents: { ...config.value.agents, members: { ...members, spaceWork: { ...spaceWork.value, ...patch } } } }, note);
}
function saveOwnerBelow(raw: string) {
  const n = Number(raw);
  const v = Number.isFinite(n) && raw.trim() !== "" ? Math.max(0, Math.min(100, Math.round(n))) : 70;
  void saveSpaceWork({ ownerBelow: v }, v === 0 ? "成员空间里的后台任务不再用你的额度（指定了 AI 的除外）" : `你的额度用到 ${v}% 以下时，成员空间里的后台任务也可以用`);
}
</script>

<template>
  <MembersSettings>
    <template #after-members="{ refresh }">
      <SetCard v-if="config?.members?.ownerSeesPersonal !== undefined" id="set-member-privacy" title="个人空间" :keys="['members.ownerSeesPersonal']">
        <template #help>只影响你能看哪些空间。成员仍能使用自己的个人空间，共享空间的权限保持原样。</template>
        <SetRow label="我可以查看成员的个人空间" hint="关掉后，你和你的助手只能看自己的个人空间和共享空间。全库回扫会暂停，没记录读取范围的旧运行也会隐藏。">
          <UiCheckbox :model-value="config.members.ownerSeesPersonal" :disabled="savingVisibility" switch
            aria-label="我可以查看成员的个人空间" @change="(v: boolean) => saveVisibility(v, refresh)" />
        </SetRow>
      </SetCard>
      <AgentAccountsAdmin :names="names" @policies="(v) => config && (config.agents.accounts = v)" @mode="saveIsolation" />
      <SetCard v-if="config" id="set-member-space-work" title="成员空间里的后台任务" :keys="['agents.members']">
        <template #help>整理、沉淀、写作、复核这类没人等着的任务，在某个成员的个人空间里跑时，算是替他做的。打开后先用他自己登录的 AI 账号或豆包授权；他没有能用的，才用你的。只在这次任务读的空间他都能看时这样做。谁出额度不改变这次任务能读写的范围。</template>
        <SetRow label="先用成员自己的 AI 账号">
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
