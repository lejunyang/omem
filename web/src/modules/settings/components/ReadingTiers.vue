<script setup lang="ts">
import { computed } from "vue";
import { toast } from "../../../store";
import { useSettings } from "../lib/ctx";
import type { AiPick } from "../../agent/lib/ai-policy";
import ReadingTierAi from "./ReadingTierAi.vue";
import SetCard from "./SetCard.vue";
import SetRow from "./SetRow.vue";

/**
 * 设置 → 定时任务 → 读的档位 (config `ingest.tiers`, src/kernel/config/knowledge.ts): how long a chat
 * of each tier waits before it is read, at most how long, and how many readings a day; when an
 * ordinary chat that keeps reading empty drops to 汇总; how many skipped batches are read anyway;
 * which AI reads each tier.
 * Every save sends the whole `ingest` object (a partial PUT replaces it).
 */
const { config, saveConfig } = useSettings();
type Tier = "follow" | "normal" | "digest";
type Field = "quietMinutes" | "maxWaitMinutes" | "maxRunsPerDay";
const TIERS: { id: Tier; label: string; help: string }[] = [
  { id: "follow", label: "跟", help: "有没结的事项、关注规则或正在做事的人牵着的会话，读得最勤" },
  { id: "normal", label: "常规", help: "工作群，或近 14 天你在里面说过话、被 @ 过的会话" },
  { id: "digest", label: "汇总", help: "近 14 天和你没关系的群，攒久一点一起读" },
];
const FIELDS: { id: Field; label: string; short: string; unit: string; max: number }[] = [
  { id: "quietMinutes", label: "安静多久再读", short: "安静", unit: "分钟", max: 10080 },
  { id: "maxWaitMinutes", label: "最多等多久", short: "最多等", unit: "分钟", max: 10080 },
  { id: "maxRunsPerDay", label: "每天最多读几次", short: "每天最多", unit: "次", max: 500 },
];
const ingest = computed(() => config.value?.ingest);
const tiers = computed(() => ingest.value?.tiers);

function whole(e: Event, min: number, max: number, old: number) {
  const input = e.target as HTMLInputElement;
  const n = Number(input.value);
  if (!input.value.trim() || !Number.isInteger(n) || n < min || n > max) {
    input.value = String(old);
    toast(`要填 ${min} 到 ${max} 的整数`, "error");
    return null;
  }
  return n;
}
async function save(patch: Record<string, unknown>) {
  await saveConfig({ ingest: { ...ingest.value, ...patch } }, "已保存");
}
async function saveTier(tier: Tier, field: Field, e: Event, max: number) {
  const n = whole(e, 1, max, tiers.value[tier][field]);
  if (n === null || n === tiers.value[tier][field]) return;
  if (field !== "maxRunsPerDay") {
    const row = { ...tiers.value[tier], [field]: n };
    if (row.maxWaitMinutes < row.quietMinutes) toast("最多等的时间比安静的时间短：到了最多等的时间就读，不等安静", "info");
  }
  await save({ tiers: { ...tiers.value, [tier]: { ...tiers.value[tier], [field]: n } } });
}
async function saveAi(tier: Tier, ai: string | AiPick | undefined) {
  const { ai: _, ...rest } = tiers.value[tier];
  await save({ tiers: { ...tiers.value, [tier]: ai ? { ...rest, ai } : rest } });
}
async function saveDemote(e: Event) {
  const n = whole(e, 0, 100, tiers.value.demoteAfterEmpty);
  if (n === null || n === tiers.value.demoteAfterEmpty) return;
  await save({ tiers: { ...tiers.value, demoteAfterEmpty: n } });
}
const auditPercent = computed(() => Math.round((ingest.value?.precheckAudit ?? 0) * 1000) / 10);
async function saveAudit(e: Event) {
  const input = e.target as HTMLInputElement;
  const n = Number(input.value);
  if (!input.value.trim() || !Number.isFinite(n) || n < 0 || n > 100) {
    input.value = String(auditPercent.value);
    return toast("要填 0 到 100", "error");
  }
  const value = Math.round(n * 10) / 1000;
  if (value === ingest.value.precheckAudit) return;
  await save({ precheckAudit: value });
}
</script>

<template>
  <SetCard v-if="tiers" id="set-reading-tiers" title="聊天按档位读" :keys="['ingest']">
    <template #help>每个会话按和你的关系分到一档，档位决定新消息等多久再读、一天最多读几次。安静时间从最后一条消息算，最多等的时间从这批第一条算，先到哪个就读。材料页里可以给一个会话固定档位或临时调档。</template>
    <div class="set-pad">
      <div class="tiers" role="table" aria-label="各档位的等待和次数">
        <div class="tier head" role="row">
          <span role="columnheader">档位</span>
          <span v-for="f in FIELDS" :key="f.id" role="columnheader" :title="f.label">{{ f.short }}<span class="unit">（{{ f.unit }}）</span></span>
        </div>
        <div v-for="t in TIERS" :key="t.id" class="tier" role="row">
          <div class="tier-name" role="rowheader">
            <strong>{{ t.label }}</strong>
            <span class="tier-help">{{ t.help }}</span>
          </div>
          <label v-for="f in FIELDS" :key="f.id" class="tier-cell" role="cell">
            <span class="cell-label">{{ f.short }}（{{ f.unit }}）</span>
            <input class="input set-num" type="number" inputmode="numeric" min="1" :max="f.max" step="1" :aria-label="`${t.label}：${f.label}`" :value="tiers[t.id][f.id]" @change="saveTier(t.id, f.id, $event, f.max)" />
          </label>
        </div>
      </div>
    </div>
    <ReadingTierAi v-for="t in TIERS" :key="`ai-${t.id}`" :tier="`${t.label}档`" :ai="tiers[t.id].ai" @save="(ai) => saveAi(t.id, ai)" />
    <SetRow label="连续几次读空后降到汇总" hint="常规档的会话连着几次读完都没有要留的，就先按汇总读；有人 @ 你或转到跟档时恢复。0 是不降">
      <input class="input set-num" type="number" inputmode="numeric" min="0" max="100" step="1" aria-label="连续几次读空后降到汇总" :value="tiers.demoteAfterEmpty" @change="saveDemote" />
    </SetRow>
    <SetRow label="跳过的批次抽查比例（%）" hint="预判说不用读、或只是闲聊的批次，按这个比例照样读一遍，看预判有没有漏；0 是不抽查">
      <input class="input set-num" type="number" inputmode="decimal" min="0" max="100" step="0.1" aria-label="跳过的批次抽查比例（百分比）" :value="auditPercent" @change="saveAudit" />
    </SetRow>
  </SetCard>
</template>

<style scoped>
.tiers {
  display: grid;
  min-width: 0;
}
.tier {
  display: grid;
  grid-template-columns: minmax(0, 1fr) repeat(3, 112px);
  gap: 8px 12px;
  align-items: center;
  padding: 10px 0;
  border-top: 1px solid var(--line);
  min-width: 0;
}
.tier.head {
  border-top: 0;
  padding-top: 0;
  font-size: 12px;
  color: var(--muted);
}
.unit {
  white-space: nowrap;
}
.tier-name {
  display: grid;
  gap: 2px;
  min-width: 0;
}
.tier-name strong {
  font-size: 14px;
  font-weight: 600;
}
.tier-help {
  font-size: 13px;
  line-height: 1.5;
  color: var(--muted);
  overflow-wrap: anywhere;
}
.tier-cell {
  display: grid;
  min-width: 0;
}
.cell-label {
  display: none;
}
@media (max-width: 640px) {
  .tier.head {
    display: none;
  }
  .tier {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }
  .tier:nth-child(2) {
    border-top: 0;
  }
  .tier-name {
    grid-column: 1 / -1;
  }
  .tier-cell {
    gap: 4px;
  }
  .cell-label {
    display: block;
    font-size: 12px;
    color: var(--muted);
    line-height: 1.4;
  }
  .tier-cell .set-num {
    width: 100%;
  }
}
</style>
