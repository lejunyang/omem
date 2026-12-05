<script setup lang="ts">
import { computed } from "vue";
import { toast } from "../store";
import { useSettings } from "../views/settings/ctx";
import SetCard from "./SetCard.vue";
import SetRow from "./SetRow.vue";
import UiCheckbox from "./UiCheckbox.vue";
import UiSegmented from "./UiSegmented.vue";
import UiSelect from "./UiSelect.vue";

/**
 * 设置 → 助手 → 自检与复盘 → Pair：帮查 (`pairing.scout`, docs/v2/pairing.md): a second, cheap agent that
 * looks up what the answering one has not seen while it works. Which AI it uses is the role
 * `pair-scout` and the AI rules' Pair category: linked, not picked again here.
 */
type Scout = { enabled: boolean; deliver: "hold" | "followup"; budgetSeconds: number; holdSeconds: number; maxNotes: number; channels: string[]; members: boolean };
const DEFAULTS: Scout = { enabled: false, deliver: "followup", budgetSeconds: 60, holdSeconds: 30, maxNotes: 3, channels: ["web", "lark-p2p"], members: false };
const { config, saveConfig } = useSettings();
const scout = computed<Scout>(() => ({ ...DEFAULTS, ...(config.value?.pairing?.scout ?? {}) }));
const off = computed(() => !scout.value.enabled);
const CHANNELS = [{ value: "web", label: "网页" }, { value: "lark-p2p", label: "飞书私聊" }, { value: "lark-group", label: "飞书群" }];
const DELIVER = [{ value: "followup", label: "先发后补" }, { value: "hold", label: "查完再发" }] as const;
const deliverHint = computed(() => scout.value.deliver === "hold"
  ? "等 Pair 查完、助手看过它的提醒再发，回答最多晚下面设的秒数"
  : "回答照常发，不变慢；Pair 答完后才查到要紧的，偶尔多一条“补充”");

function save(change: Partial<Scout>) {
  return saveConfig({ pairing: { ...(config.value.pairing ?? {}), scout: { ...scout.value, ...change } } });
}
/** A number typed into one of the boxes: refused with the reason, the box back to what is saved. */
function number(e: Event, key: "budgetSeconds" | "holdSeconds" | "maxNotes") {
  const input = e.target as HTMLInputElement;
  const v = Number(input.value);
  const [min, max, what] = key === "budgetSeconds" ? [10, 600, "帮查最多查多久填 10–600 秒"]
    : key === "holdSeconds" ? [0, scout.value.budgetSeconds, `回答最多等多久填 0–${scout.value.budgetSeconds} 秒，不能超过帮查的时限`]
    : [1, 8, "每轮最多几条提醒填 1–8"];
  if (!input.value.trim() || !Number.isInteger(v) || v < min || v > max) {
    input.value = String(scout.value[key]);
    toast(what, "error");
    return;
  }
  // The wait never exceeds the time limit (the server refuses that): a shorter limit pulls it down too.
  if (key === "budgetSeconds" && scout.value.holdSeconds > v) {
    void save({ budgetSeconds: v, holdSeconds: v }).then((r) => r && toast(`回答最多等多久也跟着改成了 ${v} 秒`, "info"));
    return;
  }
  void save({ [key]: v });
}
function channels(v: string[]) {
  if (!v.length) { toast("至少选一个渠道；不想用就关掉上面的开关", "error"); return; }
  void save({ channels: v });
}
</script>

<template>
  <SetCard v-if="config" id="set-pairing" title="Pair：帮查" :keys="['pairing']">
    <template #help>助手回答时，另起一个便宜的模型在旁边查它没看到的记忆、经验和以前的类似问题，查到了就带着出处递给它，用不用由助手决定。每个问题多一次短的运行，默认用省的那组 AI；用哪个 AI 在 Agent 页的 pair-scout 角色和设置里的 AI 规则（“Pair”这一类）里改。</template>
    <template #aside>
      <RouterLink class="small" :to="{ path: '/agents', query: { tab: 'agents', role: 'pair-scout' } }">它用哪个 AI</RouterLink>
    </template>
    <SetRow label="开启帮查" hint="每答一个问题多跑一次便宜模型的短运行，查不到就不出声">
      <UiCheckbox :model-value="scout.enabled" switch aria-label="开启帮查" @change="(v) => save({ enabled: v })" />
    </SetRow>
    <SetRow label="回答怎么发" :hint="deliverHint" :off="off">
      <UiSegmented :model-value="scout.deliver" size="sm" aria-label="回答怎么发" :options="[...DELIVER]" @change="(v) => save({ deliver: v })" />
    </SetRow>
    <SetRow label="帮查最多查多久" hint="10–600 秒，到点停下，已交的提醒照样算" :off="off">
      <input class="input set-num" type="number" inputmode="numeric" min="10" max="600" step="1" aria-label="帮查最多查多久（秒）" :value="scout.budgetSeconds" @change="number($event, 'budgetSeconds')" />
    </SetRow>
    <SetRow v-if="scout.deliver === 'hold'" label="回答最多等多久" :hint="`0–${scout.budgetSeconds} 秒，到点就发原回答；0 是不多等`" :off="off">
      <input class="input set-num" type="number" inputmode="numeric" min="0" :max="scout.budgetSeconds" step="1" aria-label="回答最多等多久（秒）" :value="scout.holdSeconds" @change="number($event, 'holdSeconds')" />
    </SetRow>
    <SetRow label="每轮最多几条提醒" hint="1–8，多出来的不送" :off="off">
      <input class="input set-num" type="number" inputmode="numeric" min="1" max="8" step="1" aria-label="每轮最多几条提醒" :value="scout.maxNotes" @change="number($event, 'maxNotes')" />
    </SetRow>
    <SetRow label="对哪些渠道开" hint="访客、有人找你和代你回复的提问都不跟" :off="off">
      <UiSelect :model-value="scout.channels" multiple size="sm" width="200px" aria-label="对哪些渠道开" placeholder="没有选渠道" :options="CHANNELS" @change="channels" />
    </SetRow>
    <SetRow label="成员自己的提问也跟" hint="成员用自己的 AI 登录时，帮查也用他的" :off="off">
      <UiCheckbox :model-value="scout.members" switch aria-label="成员自己的提问也跟" @change="(v) => save({ members: v })" />
    </SetRow>
    <div class="set-pad"><p class="muted small">单个对话可以自己改：发 <code>/pair 帮查</code> 打开，<code>/pair 查完再发</code> 或 <code>/pair 先发后补</code> 换发法，<code>/pair 关</code> 关掉，只发 <code>/pair</code> 看现在是什么。</p></div>
  </SetCard>
</template>
