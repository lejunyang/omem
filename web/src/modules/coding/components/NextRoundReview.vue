<script setup lang="ts">
import { modelLabel } from "../../agent/lib/model-names";
import { computed, ref, watch } from "vue";
import { get } from "../../../api";
import { hasCap } from "../../../lib/caps";
import AiDefaults from "../../agent/components/AiDefaults.vue";
import UiCheckbox from "../../../ui/UiCheckbox.vue";
import UiSelect from "../../../ui/UiSelect.vue";
import type { FixDraft } from "../../runs/lib/quotes";

/**
 * The review the next round (and the rounds after it) gets, chosen with the fix: a tier — lighter
 * than before is fine (“这轮从简”) — whether to split the requirement again, whether each round's
 * checks take another model, and the functional reviewer's AI. One line saying what is set; the
 * choices open on demand. Left alone, the rounds keep what they had. Same as telling the assistant.
 */
const props = defineProps<{ draft: FixDraft }>();
type Tier = { id: string; name: string; checkCount: number };
type Backend = { id: string; name?: string; installed: boolean; transport: string; model?: string; effort?: string };

const open = ref(false);
const tiers = ref<Tier[]>([]);
const backends = ref<Backend[]>([]);
// Loaded the first time the choices open: most fixes keep the review as it was.
watch(open, async (o) => {
  if (!o) return;
  try {
    if (!tiers.value.length) tiers.value = (await get<{ tiers: Tier[] }>("/api/review-tiers")).tiers;
    if (hasCap("settings.assistant.view") && !backends.value.length)
      backends.value = (await get<{ agents: Backend[] }>("/api/settings?section=assistant")).agents;
  } catch {
    /* the fix still starts with the rounds' own review */
  }
});
const ROTATE = [{ value: "" as const, label: "按档位设置" }, { value: "on" as const, label: "每轮换模型" }, { value: "off" as const, label: "不换模型" }];
const tierOptions = computed(() => [{ value: "", label: "沿用之前的" }, ...tiers.value.map((t) => ({ value: t.id, label: `「${t.name}」档`, hint: `${t.checkCount} 项评审` }))]);
const summary = computed(() => {
  const d = props.draft;
  const parts = [
    d.tier ? `「${tiers.value.find((t) => t.id === d.tier)?.name ?? d.tier}」档` : "",
    d.split ? "" : "不拆需求",
    d.rotate === "on" ? "每轮换模型" : d.rotate === "off" ? "不换模型" : "",
    d.ai.agent ? `功能评审用 ${[d.ai.agent, modelLabel(d.ai.model)].filter(Boolean).join(" · ")}` : "",
  ].filter(Boolean);
  return parts.length ? parts.join("，") : "沿用之前的";
});
</script>

<template>
  <div class="next-review small">
    <button class="lnk" :aria-expanded="open" @click="open = !open">之后的评审：{{ summary }} {{ open ? "▴" : "▾" }}</button>
    <div v-if="open" class="choices">
      <span class="muted">档位</span>
      <UiSelect v-model="draft.tier" :options="tierOptions" size="sm" width="170px" aria-label="之后各轮的评审档位" />
      <span class="muted">换模型</span>
      <div class="row wrap">
        <UiSelect :model-value="draft.rotate ?? ''" :options="ROTATE" size="sm" width="150px" aria-label="之后各轮评审换不换模型" @update:model-value="(v) => (draft.rotate = v)" />
        <UiCheckbox v-model="draft.split" size="sm">拆需求</UiCheckbox>
      </div>
      <span class="muted">功能评审 AI</span>
      <AiDefaults :model-value="draft.ai" :backends="backends.map((b) => ({ ...b, name: b.name || b.id }))" default-backend="" @update:model-value="(v) => (draft.ai = v)" />
    </div>
  </div>
</template>

<style scoped>
.next-review { display: grid; gap: 8px; min-width: 0; }
.next-review > .lnk { justify-self: start; text-align: left; }
.choices { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 8px 12px; align-items: center; padding: 10px 12px; border-radius: 8px; background: var(--sunken); }
.choices .row { gap: 12px; }
@media (max-width: 560px) {
  .choices { grid-template-columns: minmax(0, 1fr); }
}
</style>
