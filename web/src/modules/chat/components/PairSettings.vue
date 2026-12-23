<script setup lang="ts">
import { computed, onMounted, watch } from "vue";
import { toast } from "../../../store";
import { useBackends, useSettings } from "../../settings/lib/ctx";
import { aiPolicy, loadAiPolicy, aiText, type AiPick } from "../../agent/lib/ai-policy";
import { loadPairDisplay, pairDisplay, pairingChange, type PairingSettings } from "../lib/pairing";
import { settingsArea } from "../../../lib/caps";
import AiPickRow from "../../agent/components/AiPickRow.vue";
import SetCard from "../../settings/components/SetCard.vue";
import SetRow from "../../settings/components/SetRow.vue";
import UiCheckbox from "../../../ui/UiCheckbox.vue";
import UiSegmented from "../../../ui/UiSegmented.vue";
import UiSelect from "../../../ui/UiSelect.vue";

/**
 * 设置 → 助手 → 自检与复盘 → Pair (`pairing`, docs/v2/loops/pairing.md): a second agent beside the answering
 * one. One preset (关 / 省 / 稳 / 自定义) decides 帮查 and 交卷检查; 盯着, 双答 and 改稿 are never in a preset
 * and only open under 自定义. Each kind is one row with its switch, its own fields folded under it.
 * Which AI the first three use is their role on the Agent page; 双答 picks its second AI here.
 *
 * Saving: `PUT /api/settings` merges `pairing` part by part (src/kernel/identity/settings-sections.ts), but the whole
 * object goes back every time with the one change applied. The preset is always sent: a fixed preset with
 * unchanged switches stays that preset; switching a kind is only offered under 自定义, sent as `custom`.
 */
type Channel = "web" | "lark-p2p" | "lark-group";
type Scout = { enabled: boolean; deliver: "hold" | "followup"; budgetSeconds: number; holdSeconds: number; maxNotes: number; channels: Channel[]; members: boolean };
type Check = { enabled: boolean; deliver: "hold" | "followup"; budgetSeconds: number; holdSeconds: number; minAnswerChars: number; channels: Channel[]; members: boolean };
type Watch = { enabled: boolean; afterMinutes: number; afterToolCalls: number; everyMinutes: number; maxLooks: number; budgetSeconds: number; askOwner: boolean; channels: Channel[]; members: boolean };
type Double = { enabled: boolean; ai: string | AiPick; timeoutSeconds: number; channels: Channel[]; members: boolean };
type Rewrite = { enabled: boolean; show: "both" | "final"; waitSeconds: number; channels: Channel[]; members: boolean };
type Preset = "off" | "frugal" | "steady" | "custom";
type Pairing = { preset: Preset; scout: Scout; check: Check; watch: Watch; double: Double; rewrite: Rewrite };
type Kind = "scout" | "check" | "watch" | "double" | "rewrite";

const CH: Channel[] = ["web", "lark-p2p"];
const DEFAULTS: Pairing = {
  preset: "off",
  scout: { enabled: false, deliver: "followup", budgetSeconds: 60, holdSeconds: 30, maxNotes: 3, channels: CH, members: false },
  check: { enabled: false, deliver: "followup", budgetSeconds: 45, holdSeconds: 45, minAnswerChars: 80, channels: CH, members: false },
  watch: { enabled: false, afterMinutes: 5, afterToolCalls: 40, everyMinutes: 5, maxLooks: 4, budgetSeconds: 60, askOwner: false, channels: CH, members: false },
  double: { enabled: false, ai: "", timeoutSeconds: 300, channels: CH, members: false },
  rewrite: { enabled: false, show: "both", waitSeconds: 45, channels: CH, members: false },
};
const { config, profiles, saveConfig } = useSettings();
const { loadProbes } = useBackends(profiles);
const p = computed<Pairing>(() => {
  const c = config.value?.pairing ?? {};
  return { preset: c.preset ?? "off", scout: { ...DEFAULTS.scout, ...c.scout }, check: { ...DEFAULTS.check, ...c.check }, watch: { ...DEFAULTS.watch, ...c.watch }, double: { ...DEFAULTS.double, ...c.double }, rewrite: { ...DEFAULTS.rewrite, ...c.rewrite } };
});
const L = computed(() => pairDisplay.labels);
const cmd = computed(() => `/${pairDisplay.command}`);
onMounted(() => void loadPairDisplay());

// ---- the preset -----------------------------------------------------------------------------------
const fixed = computed(() => p.value.preset !== "custom");
const PRESET_SAYS: Record<Preset, string> = {
  off: "五种都不开",
  frugal: "只开帮查：每个问题多一次便宜模型的短运行",
  steady: "开帮查和交卷检查：多一次查、一次读，有要紧的缺口补答一轮",
  custom: "下面五种各自开关",
};
const presetOptions = computed(() => (["off", "frugal", "steady", "custom"] as Preset[]).map((v) => ({ value: v, label: L.value.presets[v] ?? v, title: PRESET_SAYS[v] })));
const presetHint = computed(() => `${PRESET_SAYS[p.value.preset]}。${L.value.watch}、${L.value.double}和${L.value.rewrite}不在任何一档里，要用就选${L.value.presets.custom}`);

const cur = () => p.value as unknown as PairingSettings;
function setPreset(v: Preset) {
  if (v === p.value.preset) return;
  void saveConfig(pairingChange(cur(), { preset: v }), `Pair 改成“${L.value.presets[v]}”`);
}
function setPart<K extends Kind>(kind: K, change: Partial<Pairing[K]>, note?: string) {
  return saveConfig(pairingChange(cur(), { kind, change }), note);
}
function toggle(kind: Kind, enabled: boolean) {
  void saveConfig(pairingChange(cur(), { kind, enabled }));
}

// ---- each kind's head row --------------------------------------------------------------------------
const ROLES: Partial<Record<Kind, string>> = { scout: "pair-scout", check: "pair-checker", watch: "pair-watcher" };
const kinds = computed(() => {
  const preset = p.value.preset, name = L.value.presets[preset];
  const inPreset = (k: Kind) => k === "scout" || k === "check";
  const heads: { kind: Kind; label: string; says: string }[] = [
    { kind: "scout", label: L.value.scout, says: "助手回答时查它没看到的记忆、经验和旧问题，带出处递给它" },
    { kind: "check", label: `交卷${L.value.check}`, says: "回答写好后按五项清单读一遍，有要紧的缺口让助手补一轮" },
    { kind: "watch", label: L.value.watch, says: "长的一轮里隔一段看进展，打转或偏题时递一句建议" },
    { kind: "double", label: L.value.double, says: "点名的重要问题由另一家的模型独立再答一遍，助手核对分歧后合成" },
    { kind: "rewrite", label: L.value.rewrite, says: "回答写好后对照消息模板看写法，没做到就让助手再写一版；只看写法，不查对错" },
  ];
  return heads.map((h) => ({
    ...h,
    on: p.value[h.kind].enabled,
    role: ROLES[h.kind],
    preset: inPreset(h.kind),
    // What stands in for the switch under a fixed preset.
    lock: !fixed.value ? "" : inPreset(h.kind) ? `“${name}”档${p.value[h.kind].enabled ? "开着" : "关着"}` : `不在“${name}”档里`,
  }));
});

// ---- the fields ------------------------------------------------------------------------------------
const CHANNELS = [{ value: "web", label: "网页" }, { value: "lark-p2p", label: "飞书私聊" }, { value: "lark-group", label: "飞书群" }];
const channelText = (cs: Channel[]) => cs.map((c) => CHANNELS.find((x) => x.value === c)?.label ?? c).join("、") || "没有渠道";
function channels(kind: Kind, v: string[]) {
  if (!v.length) { toast("至少选一个渠道；不想用就把这一种关掉", "error"); return; }
  void setPart(kind, { channels: v as Channel[] });
}
/**
 * A number typed into one box: refused with the reason, the box back to what is saved. A time limit
 * shorter than the wait pulls the wait down too (the server refuses a wait longer than the limit).
 */
function num(kind: Kind, key: string, e: Event, min: number, max: number, what: string, integer = true) {
  const input = e.target as HTMLInputElement;
  const v = Number(input.value);
  const cur = (p.value[kind] as Record<string, unknown>)[key];
  if (!input.value.trim() || !Number.isFinite(v) || (integer && !Number.isInteger(v)) || v < min || v > max) {
    input.value = String(cur);
    toast(`${what}填 ${min}–${max}`, "error");
    return;
  }
  if (v === cur) return;
  const part = p.value[kind] as { holdSeconds?: number };
  if (key === "budgetSeconds" && part.holdSeconds !== undefined && part.holdSeconds > v) {
    void setPart(kind, { budgetSeconds: v, holdSeconds: v } as never).then((r) => r && toast(`回答最多等多久也跟着改成了 ${v} 秒`, "info"));
    return;
  }
  void setPart(kind, { [key]: v } as never);
}
const scoutDeliver = [{ value: "followup", label: "先发后补" }, { value: "hold", label: "查完再发" }] as const;
const checkDeliver = computed(() => [{ value: "followup" as const, label: L.value.followup }, { value: "hold" as const, label: L.value.checkHold }]);
const REWRITE_SHOW = [{ value: "both" as const, label: "两版都发" }, { value: "final" as const, label: "只发最终版" }];
const summary = computed<Record<Kind, string>>(() => {
  const { scout: s, check: c, watch: w, double: d, rewrite: r } = p.value;
  return {
    scout: [s.deliver === "hold" ? "查完再发" : "先发后补", `查 ${s.budgetSeconds} 秒`, `每轮 ${s.maxNotes} 条`, channelText(s.channels), s.members ? "含成员" : ""].filter(Boolean).join(" · "),
    check: [c.deliver === "hold" ? L.value.checkHold : L.value.followup, `查 ${c.budgetSeconds} 秒`, `短于 ${c.minAnswerChars} 字不查`, channelText(c.channels), c.members ? "含成员" : ""].filter(Boolean).join(" · "),
    watch: [`${w.afterMinutes} 分钟或 ${w.afterToolCalls} 次调用后看`, `每 ${w.everyMinutes} 分钟`, `最多 ${w.maxLooks} 次`, w.askOwner ? "可以问你" : "不问你", channelText(w.channels)].join(" · "),
    double: [doubleAiText.value, `总时限 ${d.timeoutSeconds} 秒`, channelText(d.channels), d.members ? "含成员" : ""].filter(Boolean).join(" · "),
    rewrite: [REWRITE_SHOW.find((o) => o.value === r.show)!.label, `最多等 ${r.waitSeconds} 秒`, channelText(r.channels), r.members ? "含成员" : ""].filter(Boolean).join(" · "),
  };
});

// ---- 双答's second AI: automatic, an AI group, or one AI -----------------------------------------------------
type AiMode = "auto" | "group" | "one";
const aiMode = computed<AiMode>(() => typeof p.value.double.ai === "object" ? "one" : p.value.double.ai ? "group" : "auto");
const AI_MODES = [{ value: "auto" as const, label: "自动选另一家" }, { value: "group" as const, label: "AI 组" }, { value: "one" as const, label: "指定一个" }];
const canSeeGroups = computed(() => settingsArea("ai", "view"));
watch(() => aiMode.value === "group" && canSeeGroups.value, (need) => { if (need) void loadAiPolicy(); }, { immediate: true });
watch(() => aiMode.value === "one" && profiles.value.length, (n) => { if (n) void loadProbes(); }, { immediate: true });
const groups = computed(() => aiPolicy.data?.groups ?? []);
const groupOptions = computed(() => {
  const cur = typeof p.value.double.ai === "string" ? p.value.double.ai : "";
  const list = groups.value.map((g) => ({ value: g.id, label: g.name, hint: g.id }));
  return cur && !list.some((g) => g.value === cur) ? [{ value: cur, label: cur }, ...list] : list;
});
const doubleAiText = computed(() => {
  const ai = p.value.double.ai;
  if (typeof ai === "object") return aiText(ai, aiPolicy.data?.backends ?? profiles.value.map((x) => ({ id: x.id, name: x.name ?? x.id, program: "", installed: x.installed, models: [], names: [] })));
  if (ai) return `AI 组 ${groups.value.find((g) => g.id === ai)?.name ?? ai}`;
  return "自动选另一家";
});
function setAiMode(m: AiMode) {
  if (m === aiMode.value) return;
  if (m === "auto") { void setPart("double", { ai: "" }); return; }
  if (m === "group") {
    const first = groups.value[0]?.id;
    if (!first) { toast(canSeeGroups.value ? "还没有 AI 组：先在 设置 → 后端与模型 → 规则 里建一组" : "你看不到 AI 组", "error"); return; }
    void setPart("double", { ai: first });
    return;
  }
  const first = profiles.value.find((x) => x.installed)?.id;
  if (!first) { toast("还没有装好的后端", "error"); return; }
  void setPart("double", { ai: { profile: first } });
}
function setOneAi(v: AiPick) {
  const ai: AiPick = { profile: v.profile, ...(v.model ? { model: v.model } : {}), ...(v.effort ? { effort: v.effort } : {}) };
  void setPart("double", { ai });
}
</script>

<template>
  <SetCard v-if="config" id="set-pairing" :title="`${L.name}：回答旁的第二个 Agent`" :keys="['pairing']">
    <template #help>助手回答时，另起一个 Agent 在旁边查遗漏、交卷前检查、盯长任务的进展，或者独立再答一遍；默认都关。帮查和检查用省的那组 AI，每个问题多一两次短运行；盯着要不弱于干活的模型，双答至少多花一倍。每种用哪个 AI 在 Agent 页对应的角色里改，双答的第二个 AI 在它的细项里选。改稿不另起 Agent，由助手自己把那条回答再写一遍，每条回答多一次短的判断。</template>
    <SetRow label="用哪一档" :hint="presetHint">
      <UiSegmented :model-value="p.preset" size="sm" aria-label="Pair 用哪一档" :options="presetOptions" @change="setPreset" />
    </SetRow>

    <div v-for="k in kinds" :key="k.kind" class="pair-kind" :data-kind="k.kind">
      <SetRow :off="!k.on">
        <template #label>{{ k.label }}</template>
        <template #hint>
          {{ k.says }}<template v-if="k.role"> · <RouterLink :to="{ path: '/agents', query: { tab: 'agents', role: k.role } }">用哪个 AI</RouterLink></template>
        </template>
        <span v-if="k.lock" class="pair-lock small" :title="!k.preset ? `${k.label}不在任何一档里，选“${L.presets.custom}”才能开` : `由“${L.presets[p.preset]}”档决定；要单独开关，选“${L.presets.custom}”`">{{ k.lock }}</span>
        <UiCheckbox v-else :model-value="k.on" switch :aria-label="`开启${k.label}`" @change="(v) => toggle(k.kind, v)" />
      </SetRow>
      <details class="pair-more">
        <summary><span class="pair-more-label">细项</span><span class="pair-more-sum">{{ summary[k.kind] }}</span></summary>

        <template v-if="k.kind === 'scout'">
          <SetRow label="回答怎么发" :hint="p.scout.deliver === 'hold' ? '等帮查查完、助手看过提醒再发，回答最多晚下面设的秒数' : '回答照常发，不变慢；之后才查到要紧的，偶尔多一条“补充”'" :off="!k.on">
            <UiSegmented :model-value="p.scout.deliver" size="sm" aria-label="帮查时回答怎么发" :options="[...scoutDeliver]" @change="(v) => setPart('scout', { deliver: v })" />
          </SetRow>
          <SetRow label="最多查多久" hint="10–600 秒，到点停下，已交的提醒照样算" :off="!k.on">
            <input class="input set-num" type="number" inputmode="numeric" min="10" max="600" aria-label="帮查最多查多久（秒）" :value="p.scout.budgetSeconds" @change="num('scout', 'budgetSeconds', $event, 10, 600, '帮查最多查多久')" />
          </SetRow>
          <SetRow v-if="p.scout.deliver === 'hold'" label="回答最多等多久" :hint="`0–${p.scout.budgetSeconds} 秒，到点就发原回答；0 是不多等`" :off="!k.on">
            <input class="input set-num" type="number" inputmode="numeric" min="0" :max="p.scout.budgetSeconds" aria-label="帮查时回答最多等多久（秒）" :value="p.scout.holdSeconds" @change="num('scout', 'holdSeconds', $event, 0, p.scout.budgetSeconds, '回答最多等多久')" />
          </SetRow>
          <SetRow label="每轮最多几条提醒" hint="1–8，多出来的不送" :off="!k.on">
            <input class="input set-num" type="number" inputmode="numeric" min="1" max="8" aria-label="每轮最多几条提醒" :value="p.scout.maxNotes" @change="num('scout', 'maxNotes', $event, 1, 8, '每轮最多几条提醒')" />
          </SetRow>
        </template>

        <template v-else-if="k.kind === 'check'">
          <SetRow label="回答怎么发" :hint="p.check.deliver === 'hold' ? '查完、必要时补好再发，飞书上显示“在复核”' : '回答照常发；查出要紧的缺口再发一条更正或补充'" :off="!k.on">
            <UiSegmented :model-value="p.check.deliver" size="sm" aria-label="检查时回答怎么发" :options="checkDeliver" @change="(v) => setPart('check', { deliver: v })" />
          </SetRow>
          <SetRow label="最多查多久" hint="10–600 秒" :off="!k.on">
            <input class="input set-num" type="number" inputmode="numeric" min="10" max="600" aria-label="检查最多查多久（秒）" :value="p.check.budgetSeconds" @change="num('check', 'budgetSeconds', $event, 10, 600, '检查最多查多久')" />
          </SetRow>
          <SetRow v-if="p.check.deliver === 'hold'" label="回答最多等多久" :hint="`0–${p.check.budgetSeconds} 秒，含补答；到点就发原回答`" :off="!k.on">
            <input class="input set-num" type="number" inputmode="numeric" min="0" :max="p.check.budgetSeconds" aria-label="检查时回答最多等多久（秒）" :value="p.check.holdSeconds" @change="num('check', 'holdSeconds', $event, 0, p.check.budgetSeconds, '回答最多等多久')" />
          </SetRow>
          <SetRow label="回答短于多少字不查" hint="0–10000 字；0 是都查" :off="!k.on">
            <input class="input set-num" type="number" inputmode="numeric" min="0" max="10000" aria-label="回答短于多少字不查" :value="p.check.minAnswerChars" @change="num('check', 'minAnswerChars', $event, 0, 10000, '回答短于多少字不查')" />
          </SetRow>
        </template>

        <template v-else-if="k.kind === 'watch'">
          <SetRow label="开始后几分钟第一次看" hint="2–60 分钟；和下一项任一先到就看" :off="!k.on">
            <input class="input set-num" type="number" inputmode="decimal" min="2" max="60" step="0.5" aria-label="开始后几分钟第一次看" :value="p.watch.afterMinutes" @change="num('watch', 'afterMinutes', $event, 2, 60, '开始后几分钟第一次看', false)" />
          </SetRow>
          <SetRow label="或者调用多少次工具后看" hint="1–1000 次；打转、没打开新出处时会提前" :off="!k.on">
            <input class="input set-num" type="number" inputmode="numeric" min="1" max="1000" aria-label="调用多少次工具后看" :value="p.watch.afterToolCalls" @change="num('watch', 'afterToolCalls', $event, 1, 1000, '调用多少次工具后看')" />
          </SetRow>
          <SetRow label="之后隔几分钟再看" hint="2–60 分钟" :off="!k.on">
            <input class="input set-num" type="number" inputmode="decimal" min="2" max="60" step="0.5" aria-label="之后隔几分钟再看" :value="p.watch.everyMinutes" @change="num('watch', 'everyMinutes', $event, 2, 60, '之后隔几分钟再看', false)" />
          </SetRow>
          <SetRow label="一轮最多看几次" hint="1–8 次" :off="!k.on">
            <input class="input set-num" type="number" inputmode="numeric" min="1" max="8" aria-label="一轮最多看几次" :value="p.watch.maxLooks" @change="num('watch', 'maxLooks', $event, 1, 8, '一轮最多看几次')" />
          </SetRow>
          <SetRow label="每次最多看多久" hint="10–600 秒" :off="!k.on">
            <input class="input set-num" type="number" inputmode="numeric" min="10" max="600" aria-label="每次最多看多久（秒）" :value="p.watch.budgetSeconds" @change="num('watch', 'budgetSeconds', $event, 10, 600, '每次最多看多久')" />
          </SetRow>
          <SetRow label="拿不准时问你" hint="一轮最多问一次；你不选，助手照常做下去" :off="!k.on">
            <UiCheckbox :model-value="p.watch.askOwner" switch aria-label="拿不准时问你" @change="(v) => setPart('watch', { askOwner: v })" />
          </SetRow>
        </template>

        <template v-else-if="k.kind === 'rewrite'">
          <SetRow label="没做到时怎么发" :hint="p.rewrite.show === 'both' ? '原回答照常发，下面写明哪里没做到；接着发改好的一版，由你选哪版更好' : '先不发，改好了只发最终那一版，回答会慢一些'" :off="!k.on">
            <UiSegmented :model-value="p.rewrite.show" size="sm" aria-label="写法没做到时怎么发" :options="REWRITE_SHOW" @change="(v) => setPart('rewrite', { show: v })" />
          </SetRow>
          <SetRow label="重写最多等多久" hint="10–600 秒，到点就用原回答" :off="!k.on">
            <input class="input set-num" type="number" inputmode="numeric" min="10" max="600" aria-label="重写最多等多久（秒）" :value="p.rewrite.waitSeconds" @change="num('rewrite', 'waitSeconds', $event, 10, 600, '重写最多等多久')" />
          </SetRow>
        </template>

        <template v-else>
          <SetRow label="第二个回答用哪个 AI" :hint="aiMode === 'auto' ? '按主答的档位选同档、不同家的模型；没有就只答一遍' : '必须和主答不是同一家，否则只答一遍'" :off="!k.on">
            <UiSegmented :model-value="aiMode" size="sm" aria-label="第二个回答用哪个 AI" :options="AI_MODES" @change="setAiMode" />
          </SetRow>
          <SetRow v-if="aiMode === 'group'" label="AI 组" :hint="canSeeGroups ? '组在 设置 → 后端与模型 → 规则 里建' : '你看不到 AI 组的名字'" :off="!k.on">
            <UiSelect :model-value="typeof p.double.ai === 'string' ? p.double.ai : ''" size="sm" width="200px" aria-label="第二个回答用的 AI 组" :options="groupOptions" @change="(v) => setPart('double', { ai: String(v) })" />
          </SetRow>
          <SetRow v-else-if="aiMode === 'one' && typeof p.double.ai === 'object'" block :off="!k.on">
            <AiPickRow :model-value="p.double.ai" :backends="profiles" :policy="aiPolicy.data?.backends" label="第二个回答用的 AI" @update:model-value="setOneAi" />
          </SetRow>
          <SetRow label="总时限" hint="10–600 秒，从第二答开始算，含合成；到点发第一个回答" :off="!k.on">
            <input class="input set-num" type="number" inputmode="numeric" min="10" max="600" aria-label="双答总时限（秒）" :value="p.double.timeoutSeconds" @change="num('double', 'timeoutSeconds', $event, 10, 600, '双答总时限')" />
          </SetRow>
        </template>

        <SetRow label="对哪些渠道开" hint="访客、有人找你和代你回复的提问都不跟" :off="!k.on">
          <UiSelect :model-value="p[k.kind].channels" multiple size="sm" width="200px" :aria-label="`${k.label}对哪些渠道开`" placeholder="没有选渠道" :options="CHANNELS" @change="(v) => channels(k.kind, v as string[])" />
        </SetRow>
        <SetRow :label="k.kind === 'double' ? '成员也能点名' : '成员自己的提问也跟'" hint="成员用自己的 AI 登录时，Pair 也用他的" :off="!k.on">
          <UiCheckbox :model-value="p[k.kind].members" switch :aria-label="`${k.label}：成员也算`" @change="(v) => setPart(k.kind, { members: v })" />
        </SetRow>
      </details>
    </div>

    <div class="set-pad">
      <p class="muted small">单个对话可以自己改：<code>{{ cmd }} {{ L.scout }}</code>、<code>{{ cmd }} {{ L.check }}</code>、<code>{{ cmd }} {{ L.watch }}</code>、<code>{{ cmd }} {{ L.rewrite }}</code>、<code>{{ cmd }} {{ L.presets.steady }}</code>、<code>{{ cmd }} {{ L.presets.off }}</code>；双答要逐问点名，发 <code>{{ cmd }} {{ L.double }} 问题</code>。只发 <code>{{ cmd }}</code> 看现在是什么。</p>
    </div>
  </SetCard>
</template>

<style scoped>
.pair-kind {
  display: grid;
  min-width: 0;
}
.pair-lock {
  color: var(--muted);
  white-space: nowrap;
}
.pair-more {
  min-width: 0;
  padding: 0 18px 10px;
}
.pair-more > summary {
  display: flex;
  align-items: baseline;
  gap: 8px;
  width: fit-content;
  max-width: 100%;
  min-width: 0;
  cursor: pointer;
  font-size: 12px;
  color: var(--muted);
  list-style: none;
}
.pair-more > summary::-webkit-details-marker {
  display: none;
}
.pair-more > summary::before {
  content: "›";
  flex: none;
  display: inline-block;
  width: 0.7em;
  transition: transform 0.15s ease;
}
.pair-more[open] > summary::before {
  transform: rotate(90deg);
}
.pair-more > summary:hover,
.pair-more > summary:focus-visible {
  color: var(--ink-2);
}
.pair-more-label {
  flex: none;
  color: var(--ink-2);
}
.pair-more-sum {
  min-width: 0;
  overflow-wrap: anywhere;
}
/* The kind's own fields: set in from the card's edge, no line above the first. */
.pair-more > :deep(.set-row) {
  padding-left: 14px;
  padding-right: 0;
  margin-left: 4px;
  border-left: 2px solid var(--line);
}
.pair-more > summary + :deep(.set-row) {
  margin-top: 8px;
}
@media (max-width: 640px) {
  .pair-more {
    padding: 0 14px 10px;
  }
}
</style>
