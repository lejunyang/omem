<script setup lang="ts">
import { computed, ref } from "vue";
import { post } from "../../../../api";
import { fmtTime, relTime, toast } from "../../../../store";
import { toneClass, type Signal } from "../../lib/signals";

/**
 * 一件需求上的提醒：先只有颜色和字，点开是谁给的、为什么、找谁、从什么时候起，和“不对”。
 * 单子现在读不到时写明数据截至几点。
 */
const props = defineProps<{ signals: Signal[]; space: string; itemId: string }>();
const id = (s: Signal, i: number) => `${s.key} ${i}`;
const open = ref<string | null>(null), said = ref<string[]>([]), busy = ref(false);
const shown = computed(() => props.signals.find((s, i) => id(s, i) === open.value));
async function dispute(s: Signal) {
  busy.value = true;
  try {
    await post(`/api/tracking/${encodeURIComponent(props.space)}/signals/dispute`, { itemId: props.itemId, signal: s.key });
    said.value.push(s.key);
    toast("记下了。同一种提醒被说几次不对，会提议团队改标准", "ok");
  } catch (e) { toast((e as Error).message, "error"); }
  finally { busy.value = false; }
}
</script>

<template>
  <div v-if="signals.length" class="signals">
    <span class="chips">
      <button v-for="(s, i) in signals" :key="id(s, i)" type="button" class="badge chip" :class="toneClass(s.tone)" :aria-expanded="open === id(s, i)" @click="open = open === id(s, i) ? null : id(s, i)">{{ s.label }}</button>
    </span>
    <span v-if="signals[0].asOf" class="note">数据截至 {{ fmtTime(signals[0].asOf) }}</span>
    <div v-if="shown" class="more">
      <p class="note">来自{{ shown.source }} · <span :title="fmtTime(shown.since)">{{ relTime(shown.since) }}出现</span></p>
      <p v-if="shown.detail">{{ shown.detail }}</p>
      <p v-if="shown.people.length">找 {{ shown.people.map(p => p.name).join("、") }}</p>
      <ul v-if="shown.evidence.length"><li v-for="e in shown.evidence" :key="e.text"><a v-if="e.url" :href="e.url" target="_blank" rel="noopener noreferrer">{{ e.text }}</a><template v-else>{{ e.text }}</template></li></ul>
      <template v-if="shown.canDispute">
        <span v-if="shown.disputed || said.includes(shown.key)" class="note">你说过这条不对</span>
        <button v-else type="button" class="btn sm" :disabled="busy" title="记下现在的样子；同一种被说几次不对，会提议团队改标准" @click="dispute(shown)">不对</button>
      </template>
    </div>
  </div>
</template>

<style scoped>
.signals { display: grid; justify-items: start; gap: 4px; min-width: 0; font-size: 12.5px; }
.chips { display: flex; flex-wrap: wrap; gap: 4px; min-width: 0; }
.chip { max-width: 100%; border: 0; font-family: inherit; cursor: pointer; white-space: normal; text-align: left; overflow-wrap: anywhere; }
.chip[aria-expanded="true"] { box-shadow: 0 0 0 1px currentColor; }
.note { color: var(--muted); }
.more { display: grid; justify-items: start; gap: 4px; width: 100%; padding: 8px 10px; border-radius: 8px; background: var(--sunken); overflow-wrap: anywhere; }
.more p, .more ul { margin: 0; min-width: 0; }
.more ul { padding-left: 16px; color: var(--ink-2); }
</style>
