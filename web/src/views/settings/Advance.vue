<script setup lang="ts">
import { toast } from "../../store";
import { useSettings } from "./ctx";
import FlowSettings from "../../components/FlowSettings.vue";
import SetGate from "../../components/SetGate.vue";
import { hasPerm } from "../../lib/caps";
import ItemSyncSettings from "../../components/ItemSyncSettings.vue";
import SetCard from "../../components/SetCard.vue";
import SetRow from "../../components/SetRow.vue";
import Skeleton from "../../components/Skeleton.vue";
import UiCheckbox from "../../components/UiCheckbox.vue";
import UiSegmented from "../../components/UiSegmented.vue";

/**
 * 设置 → 助手 → 推进工作: how far the assistant goes on without the owner (auto-advance, flows following
 * their chats and gates, commits made by hand, design first, where studies run) and when items close themselves.
 */
const { config, load, saveConfig } = useSettings();

async function saveAutoAdvance(key: "turns" | "codeRounds", raw: string) {
  const [min, max, fallback] = key === "turns" ? [0, 50, 6] : [1, 20, 3];
  const n = Number(raw);
  const v = Number.isFinite(n) && raw.trim() !== "" ? Math.max(min, Math.min(max, Math.round(n))) : fallback;
  const cur = config.value.agents?.autoAdvance ?? { turns: 6, codeRounds: 3 };
  await saveConfig({ agents: { ...config.value.agents, autoAdvance: { ...cur, [key]: v } } }, key === "turns" ? `多 Agent 自动推进最多 ${v} 次` : `编码交办自动推进到第 ${v} 轮`);
  void load();
}
async function saveFlows(key: "autoAdvance" | "staleDays", raw: string) {
  const [max, fallback] = key === "autoAdvance" ? [20, 3] : [365, 2];
  const n = Number(raw);
  const v = Number.isFinite(n) && raw.trim() !== "" ? Math.max(1, Math.min(max, Math.round(n))) : fallback;
  await saveConfig({ flows: { ...(config.value.flows ?? {}), [key]: v } }, key === "autoAdvance" ? `会自己开始下一轮的流程，连着自己做 ${v} 段后，新一轮先问你` : `停在等你的阶段 ${v} 天后提醒`);
  void load();
}
async function savePreCheck(v: boolean) {
  const cur = config.value.agents?.autoAdvance ?? { turns: 6, codeRounds: 3 };
  await saveConfig({ agents: { ...config.value.agents, autoAdvance: { ...cur, preCheck: v } } }, v ? "新交办开始编码前先做检查" : "新交办直接开始编码");
  void load();
}
/** agents.autoAdvance.codeOnQuota (agents/code-stops.ts): what a coding round does when its AI's quota is spent (or, for `switch`, its queue is full) and no backend of its tier is left. */
const ON_QUOTA: Record<string, { label: string; hint: string; saved: string }> = {
  switch: { label: "换模型接着做", hint: "额度用完或排队太久、又没有不低于原档位的后端可换时，改用其余可用的模型（可能比原来的弱，评审照常把关）；额度用完又都用不了就等额度恢复后自己接着做", saved: "编码时额度用完：换别的模型接着做，没有可换的就等额度恢复" },
  wait: { label: "等额度恢复", hint: "没有不低于原档位的后端可换时先停着，额度恢复后自己接着上次的进度做，不换更弱的模型；排队太久时停下等你", saved: "编码时额度用完：等额度恢复后自己接着做" },
  stop: { label: "停下等我", hint: "没有不低于原档位的后端可换时停下，等你点“重试”或跟助手说继续", saved: "编码时额度用完：停下等你" },
};
async function saveOnQuota(v: string) {
  const cur = config.value.agents?.autoAdvance ?? { turns: 6, codeRounds: 3 };
  await saveConfig({ agents: { ...config.value.agents, autoAdvance: { ...cur, codeOnQuota: v } } }, ON_QUOTA[v].saved);
  void load();
}
/** agents.design (docs/v2/coding-plan.md §3): whether delegations write a design first, and who confirms it. */
async function saveDesign(patch: { mode?: string; confirm?: string }) {
  const cur = config.value.agents?.design ?? { mode: "auto", confirm: "owner" };
  const next = { ...cur, ...patch };
  await saveConfig({ agents: { ...config.value.agents, design: next } }, patch.mode ? `方案先行：${({ auto: "按编码前检查的判断", always: "每次交办都先写方案", never: "不写方案" } as Record<string, string>)[next.mode]}` : next.confirm === "assistant" ? "没有要你定的问题时由助手确认方案" : "方案都由你确认");
  void load();
}
/** agents.codeCi (agents/code-ci.ts): watching the CI after a delegation's branch is pushed. */
async function saveCi(patch: Record<string, unknown>, note: string) {
  const cur = config.value.agents?.codeCi ?? { enabled: true, maxFixRounds: 3, redeliver: "ask", timeoutMinutes: 180, noneAfterMinutes: 10 };
  await saveConfig({ agents: { ...config.value.agents, codeCi: { ...cur, ...patch } } }, note);
  void load();
}
function saveCiRounds(raw: string) {
  const n = Math.round(Number(raw));
  const v = Number.isFinite(n) && raw.trim() !== "" ? Math.max(0, Math.min(10, n)) : 3;
  void saveCi({ maxFixRounds: v }, v ? `CI 没过时最多自动修 ${v} 轮` : "CI 没过时先问你，不自动修");
}
const itemKinds = [["todo", "待办"], ["decision", "待决定"], ["watch", "关注"], ["waiting", "等待回复"], ["reminder", "提醒过后"]] as const;
async function saveItems(patch: Record<string, unknown>) {
  await saveConfig({ items: { ...config.value.items, ...patch } }, "已保存事项收尾设置");
}
async function saveItemDays(kind: string, raw: string) {
  const n = Math.round(Number(raw));
  if (!Number.isFinite(n) || n < 1 || n > 365) return toast("天数要在 1 到 365 之间", "error");
  await saveItems({ days: { ...config.value.items.days, [kind]: n } });
}
</script>

<template>
  <Skeleton v-if="!config" :rows="6" />
  <div v-else class="stack">
    <SetCard id="set-auto-advance" title="自动推进" :keys="['agents.autoAdvance', 'flows']">
      <template #help>没等你回复时，助理最多替你往下推几步。到上限后它会汇报进展、问你是否继续；你回一句“继续”，计数重新开始。</template>
      <SetRow :keys="['agents.autoAdvance']" label="多 Agent 工作最多自动交办几次" hint="从你上次说话算起，0–50；0 表示每轮都先问你">
        <input class="input set-num" type="number" inputmode="numeric" min="0" max="50" aria-label="多 Agent 工作最多自动交办几次" :value="config.agents?.autoAdvance?.turns ?? 6" @change="saveAutoAdvance('turns', ($event.target as HTMLInputElement).value)" />
      </SetRow>
      <SetRow :keys="['agents.autoAdvance']" label="编码交办自动改到第几轮" hint="评审要求修改时，1–20">
        <input class="input set-num" type="number" inputmode="numeric" min="1" max="20" aria-label="编码交办自动改到第几轮" :value="config.agents?.autoAdvance?.codeRounds ?? 3" @change="saveAutoAdvance('codeRounds', ($event.target as HTMLInputElement).value)" />
      </SetRow>
      <SetRow :keys="['agents.autoAdvance']" label="编码时 AI 额度用完或排不上">
        <template #hint>{{ ON_QUOTA[config.agents?.autoAdvance?.codeOnQuota ?? 'switch'].hint }}</template>
        <UiSegmented :model-value="config.agents?.autoAdvance?.codeOnQuota ?? 'switch'" size="sm" aria-label="编码时 AI 额度用完或排不上" :options="Object.entries(ON_QUOTA).map(([value, o]) => ({ value, label: o.label }))" @change="saveOnQuota" />
      </SetRow>
      <SetRow :keys="['flows']" label="会自己开始下一轮的流程，连着自己做几段后新一轮先问你" hint="只管循环的流程；一轮里的阶段按定义走，不因为段数问你。1–20">
        <input class="input set-num" type="number" inputmode="numeric" min="1" max="20" aria-label="会自己开始下一轮的流程，连着自己做几段后新一轮先问你" :value="config.flows?.autoAdvance ?? 3" @change="saveFlows('autoAdvance', ($event.target as HTMLInputElement).value)" />
      </SetRow>
      <SetRow :keys="['flows']" label="流程停在等你的阶段，几天后提醒" hint="1–365，之后每次间隔加倍">
        <input class="input set-num" type="number" inputmode="numeric" min="1" max="365" aria-label="停在等你的阶段过几天提醒" :value="config.flows?.staleDays ?? 2" @change="saveFlows('staleDays', ($event.target as HTMLInputElement).value)" />
      </SetRow>
      <SetRow :keys="['agents.autoAdvance']" label="编码前检查" hint="新交办开始编码前，先查会碰到什么、以前出过什么问题、改完要回归什么">
        <UiCheckbox :model-value="config.agents?.autoAdvance?.preCheck !== false" switch aria-label="编码前检查" @change="savePreCheck" />
      </SetRow>
    </SetCard>

    <SetGate :keys="['flows', 'studies']"><FlowSettings :flows="config.flows" :studies="config.studies" @save="(partial, note) => saveConfig(partial, note).then(() => load())" /></SetGate>

    <SetCard id="set-design" title="方案先行" :keys="['agents.design']">
      <template #help>值得的交办在编码前先写一份方案：几个决定，每个说清改什么、为什么、不选什么，有要你定的就问你。你确认后编码 Agent 照它做，评审也对照它看。写方案的是角色“写方案”，在 Agent 页给它选最强的模型。仓库空间的设置里也可以让某个仓库总是先写；你对助手说“不用方案，直接改”时这次不写。</template>
      <SetRow label="什么时候先写方案">
        <template #hint>{{ (config.agents?.design?.mode ?? 'auto') === 'auto' ? "要改现有分工或接口、有两种以上说得通的做法、或要求重构时" : config.agents?.design?.mode === 'always' ? "每次交办都先写" : "都不写" }}</template>
        <UiSegmented :model-value="config.agents?.design?.mode ?? 'auto'" size="sm" aria-label="什么时候先写方案" :options="[{ value: 'auto', label: '自动' }, { value: 'always', label: '总是' }, { value: 'never', label: '从不' }]" @change="(v) => saveDesign({ mode: v })" />
      </SetRow>
      <SetRow label="谁来确认">
        <UiSegmented :model-value="config.agents?.design?.confirm ?? 'owner'" size="sm" aria-label="谁来确认方案" :options="[{ value: 'owner', label: '我确认' }, { value: 'assistant', label: '没有要我定的就由助手确认' }]" @change="(v) => saveDesign({ confirm: v })" />
      </SetRow>
    </SetCard>

    <SetCard id="set-code-ci" title="推送后盯 CI" :keys="['agents.codeCi']">
      <template #help>交办的分支推上去以后，omem 隔一会儿查一次这个提交的 CI（要有认得这个仓库的插件，比如 GitHub，并且你连接过）。没过就把失败的检查和日志交回那次交办接着修；看起来不是代码的问题、同一处修了还失败、或到了轮数上限时先问你。</template>
      <SetRow label="推送后盯 CI">
        <UiCheckbox :model-value="config.agents?.codeCi?.enabled !== false" switch aria-label="推送后盯 CI" @change="(v) => saveCi({ enabled: v }, v ? '推送后盯 CI' : '推送后不再盯 CI')" />
      </SetRow>
      <template v-if="config.agents?.codeCi?.enabled !== false">
        <SetRow label="没过时最多自动修几轮" hint="同一次交办同一条分支上累计，0–10；0 表示每次都先问你">
          <input class="input set-num" type="number" inputmode="numeric" min="0" max="10" aria-label="CI 没过时最多自动修几轮" :value="config.agents?.codeCi?.maxFixRounds ?? 3" @change="saveCiRounds(($event.target as HTMLInputElement).value)" />
        </SetRow>
        <SetRow label="修好以后怎么推送">
          <template #hint>{{ (config.agents?.codeCi?.redeliver ?? 'ask') === 'auto' ? "你推送过的分支，CI 修复评审通过后自动再推一次；推不上去时还是问你" : "照常出确认卡片，等你推送" }}</template>
          <UiSegmented :model-value="config.agents?.codeCi?.redeliver ?? 'ask'" size="sm" aria-label="CI 修好以后怎么推送" :options="[{ value: 'ask', label: '等我确认' }, { value: 'auto', label: '自动再推送' }]" @change="(v) => saveCi({ redeliver: v }, v === 'auto' ? 'CI 修好后自动再推送' : 'CI 修好后等你确认推送')" />
        </SetRow>
      </template>
    </SetCard>

    <SetCard id="set-uidesign-lint" title="交任务时查界面规范" :keys="['uidesign']">
      <template #help>编码任务改了样式或组件文件、仓库所在空间又有设计规范时，交这一项（finish_task）前宿主按规范查改过的行：有错误的不算完成，编码 Agent 照建议改；连着挡了三次第四次放行，并在这一项上写明没过。只有提醒的照常完成，提醒附在这一项上。规范读不了时不挡，写明没查。</template>
      <SetRow label="交任务时查界面规范">
        <UiCheckbox :model-value="config.uidesign?.lintOnFinish !== false" switch aria-label="交任务时查界面规范" @change="(v) => saveConfig({ uidesign: { ...(config.uidesign ?? {}), lintOnFinish: v } }, v ? '编码交任务时按界面规范查改过的行' : '编码交任务时不再查界面规范').then(() => load())" />
      </SetRow>
    </SetCard>

    <SetCard v-if="config.items" id="set-item-expiry" title="事项自动收尾" :keys="['items']">
      <template #help>做完的事不用回来点完成。一件事项在下面的天数里没有新进展（你改动它、或有新的材料记进来），就标为“过期”；截止或提醒时间还没到的不会过期，提醒在时间过后一天过期。过期不算完成，有新进展会自动重新打开。每天的“事项清点”卡片里可以逐条保留或恢复。</template>
      <SetRow label="没有进展的事项按期限自动过期">
        <UiCheckbox :model-value="config.items.expiry" switch aria-label="没有进展的事项按期限自动过期" @change="(v) => saveItems({ expiry: v })" />
      </SetRow>
      <SetRow v-if="config.items.expiry" label="多少天没进展算过期" block>
        <div class="days">
          <label v-for="[k, l] in itemKinds" :key="k" class="day">
            <span class="small muted">{{ l }}</span>
            <span class="day-in"><input class="input set-num" type="number" inputmode="numeric" min="1" max="365" :aria-label="`${l}（天）`" :value="config.items.days[k]" @change="saveItemDays(k, ($event.target as HTMLInputElement).value)" /><span class="small muted">天</span></span>
          </label>
        </div>
      </SetRow>
      <SetRow label="你回过话的交给助理判断是否已办" hint="在来源会话里回过话、回了表情的事项；DONE 表情直接关">
        <UiCheckbox :model-value="config.items.infer" switch aria-label="你回过话的事项交给助理判断是否已办" @change="(v) => saveItems({ infer: v })" />
      </SetRow>
    </SetCard>

    <ItemSyncSettings v-if="hasPerm('connector.use')" />
  </div>
</template>

<style scoped>
.days {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 24px;
}
.day {
  display: grid;
  gap: 4px;
}
.day-in {
  display: flex;
  align-items: center;
  gap: 4px;
}
.day-in .set-num.input {
  width: 64px;
}
</style>
