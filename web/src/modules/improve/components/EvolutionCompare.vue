<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { get, onServerEvent, type Ask } from "../../../api";
import { diffLayout, diffLayoutOptions, splitFits } from "../../../lib/diffLayout";
import BehaviorChange, { type BehaviorChangeView } from "./BehaviorChange.vue";
import ChangeBlocks, { type ChangeFile } from "../../../ui/diff/ChangeBlocks.vue";
import Icon from "../../../ui/Icon.vue";
import RichText from "../../../ui/RichText.vue";
import SideSheet from "../../../ui/SideSheet.vue";
import Skeleton from "../../../ui/Skeleton.vue";
import UiSegmented from "../../../ui/UiSegmented.vue";

/**
 * The full before/after of one entry of 进化, in a sheet over the list it was opened from (the list
 * keeps its filters and place; Esc, the close button and the browser's back return to it). A change
 * the assistant made shows what BehaviorChange shows; a proposed prompt or skill is read against what
 * is in use now. The list (EvolutionFeed) owns the address (`?change=<entry>`) and the actions.
 */
type Action = "undo" | "adopt" | "reject";
type ProposalEntry = { id: string; object: { type?: string; label: string; name: string }; by?: { name: string }; effect: string; reason: string | null; state: string; actions: Action[]; revise: boolean };
const props = defineProps<{ id: string; busy?: boolean }>();
const emit = defineEmits<{ close: []; changed: []; revise: [id: string]; act: [id: string, action: Action]; adjust: [id: string] }>();

const loading = ref(true);
const error = ref("");
const change = ref<{ ask: Ask; change: BehaviorChangeView } | null>(null);
const proposal = ref<{ entry: ProposalEntry; compare: ChangeFile[] | null } | null>(null);
const canRevise = ref(false);
const askId = computed(() => (props.id.startsWith("change:") ? props.id.slice(7) : ""));
let seq = 0;
async function load() {
  const mine = ++seq;
  error.value = "";
  try {
    if (askId.value) {
      const [r, d] = await Promise.all([
        get<{ type: string; ask: Ask; change?: BehaviorChangeView }>(`/api/ui/${encodeURIComponent(askId.value)}`),
        get<{ entry: { revise: boolean } }>(`/api/evolution/${encodeURIComponent(props.id)}`).catch(() => null),
      ]);
      if (mine !== seq) return;
      if (!r.change) throw new Error("这条记录没有对照。");
      change.value = { ask: r.ask, change: r.change };
      canRevise.value = !!d?.entry.revise;
      proposal.value = null;
    } else {
      const r = await get<{ entry: ProposalEntry; compare: ChangeFile[] | null }>(`/api/evolution/${encodeURIComponent(props.id)}`);
      if (mine !== seq) return;
      proposal.value = r;
      change.value = null;
    }
  } catch (e) {
    if (mine !== seq) return;
    change.value = proposal.value = null;
    error.value = (e as Error).message;
  } finally {
    if (mine === seq) loading.value = false;
  }
}
watch(() => props.id, () => { loading.value = true; change.value = proposal.value = null; void load(); }, { immediate: true });
const off = onServerEvent((e) => {
  if (e.type === "ask" && e.id === askId.value) void load();
});
onBeforeUnmount(() => { ++seq; off(); });
defineExpose({ reload: load });

const sideable = computed(() => splitFits.value && !!proposal.value?.compare?.some((f) => f.status === "changed"));
/** Side by side wants the room; one column reads best at the width of a page. */
const width = computed(() => {
  const files = change.value?.change.files ?? proposal.value?.compare ?? [];
  return diffLayout.value === "split" && splitFits.value && files.some((f) => f.status === "changed") ? 1180 : 860;
});
const ACTION: Record<Action, string> = { undo: "撤回", adopt: "采纳", reject: "不要" };
/** Someone's skill offered to the team (EvolutionFeed says the same): 改一下再采纳 beside 采纳, and 不采纳 with a word for them. */
const share = computed(() => !!proposal.value && props.id.startsWith("proposal:") && proposal.value.entry.object.label === "提给团队的技能");
const fromMember = computed(() => share.value || (proposal.value?.entry.object.type === "skill" && / 提的改动：/.test(proposal.value.entry.effect)));
/** The list reads itself and this sheet again (`reload`). */
const answered = () => emit("changed");
</script>

<template>
  <SideSheet label="完整对照" :width="width" @close="emit('close')">
    <template #head>
      <button type="button" class="btn ghost sm back" @click="emit('close')"><Icon name="left" :size="14" />返回</button>
      <span class="muted small">{{ proposal ? "提议的完整对照" : "改动的完整对照" }}</span>
    </template>
    <Skeleton v-if="loading" variant="lines" :rows="6" />
    <p v-else-if="error" class="muted">{{ error }}</p>
    <BehaviorChange v-else-if="change" :ask="change.ask" :change="change.change" :revise="canRevise" @answered="answered" @revise="emit('revise', id)" />
    <article v-else-if="proposal" class="prop">
      <header class="head">
        <p class="kicker small">{{ proposal.entry.object.label }} · {{ proposal.entry.object.name }}</p>
        <h1>{{ proposal.entry.effect }}</h1>
        <p v-if="proposal.entry.reason" class="why"><RichText :text="`为什么提：${proposal.entry.reason}`" breaks /></p>
        <div class="row acts">
          <template v-for="a in proposal.entry.actions" :key="a">
            <button class="btn sm" :class="a === 'adopt' ? 'primary' : 'ghost'" :disabled="busy" @click="emit('act', id, a)">{{ a === "reject" && fromMember ? "不采纳" : ACTION[a] }}</button>
            <button v-if="a === 'adopt' && share" class="btn sm ghost" :disabled="busy" @click="emit('adjust', id)">改一下再采纳</button>
          </template>
          <button v-if="proposal.entry.revise" class="btn sm" :disabled="busy" @click="emit('revise', id)">接着改</button>
          <span v-if="proposal.entry.state === 'pending'" class="muted small">还没生效，等你定。</span>
          <span class="spacer" />
          <UiSegmented v-if="sideable" v-model="diffLayout" size="sm" :options="diffLayoutOptions" aria-label="对照的排列" />
        </div>
      </header>
      <ChangeBlocks v-if="proposal.compare?.length" :files="proposal.compare" :sides="['现在在用的', '提议的']" />
      <p v-else class="muted">这条记录没有对照。</p>
    </article>
  </SideSheet>
</template>

<style scoped>
.back { display: inline-flex; align-items: center; gap: 4px; margin-left: -8px; }
.prop { display: grid; gap: 20px; min-width: 0; }
.head { display: grid; gap: 8px; min-width: 0; }
.kicker { margin: 0; color: var(--muted); overflow-wrap: anywhere; }
.head h1 { margin: 0; font-size: 22px; font-weight: 650; overflow-wrap: anywhere; }
.why { margin: 0; color: var(--ink-2); overflow-wrap: anywhere; }
.acts { gap: 8px; flex-wrap: wrap; align-items: center; }
</style>
