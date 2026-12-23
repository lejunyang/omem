<script setup lang="ts">
import { computed, onMounted } from "vue";
import Icon from "../../../ui/Icon.vue";
import { loadPairDisplay, pairDisplay, pairIcon, pairLine, pairLineShown, pairLink, pairParts, type PairMetaAll } from "../lib/pairing";

/**
 * The one quiet line under an answer Pair ran beside (docs/v2/loops/pairing.md): what 帮查 sent, what the
 * check found, what 盯着 said while it worked, how 双答 ended, what 改稿 found wrong with the writing. The words are the server's (`line`);
 * nothing at all when no kind has anything to say. It links to the one Pair run that spoke, or to the
 * answer's own run (`turnRunId`), which lists every Pair run under it.
 */
const props = defineProps<{ pairing: PairMetaAll; turnRunId?: string | null }>();
onMounted(() => void loadPairDisplay());
const shown = computed(() => pairLineShown(props.pairing));
const text = computed(() => pairLine(props.pairing));
const to = computed(() => pairLink(props.pairing, props.turnRunId));
const icon = computed(() => pairIcon(props.pairing));
const title = computed(() => {
  const parts = pairParts(props.pairing), name = pairDisplay.labels.name;
  const said = [
    parts.scout ? `${pairDisplay.labels.scout}：查干活的没看到的材料，提醒送到时干活的自己决定用不用` : "",
    parts.check ? "交卷检查：按五项清单读了一遍回答，有要紧的缺口就补一轮" : "",
    parts.watch ? `${pairDisplay.labels.watch}：长的一轮里隔一段看进展，必要时递一句建议或问你` : "",
    parts.double ? `${pairDisplay.labels.double}：另一家的模型独立答一遍，助手核对分歧后合成` : "",
    parts.rewrite ? `${pairDisplay.labels.rewrite}：对照消息模板看写法，没做到的由助手再写一版；只看写法，不查对错` : "",
  ].filter(Boolean);
  return `${name} 在旁边做了这些——${said.join("；")}。点开看 ${name} 这一轮的运行。`;
});
</script>

<template>
  <router-link v-if="shown && to" class="pair-line small" :to="`/runs/${to}`" :title="title">
    <Icon :name="icon" :size="13" /><span>{{ text }}</span><Icon name="right" :size="12" class="go" />
  </router-link>
  <span v-else-if="shown" class="pair-line small" :title="title"><Icon :name="icon" :size="13" /><span>{{ text }}</span></span>
</template>

<style scoped>
.pair-line {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  width: fit-content;
  max-width: 100%;
  min-width: 0;
  margin-top: 2px;
  color: var(--muted);
  text-decoration: none;
}
.pair-line span {
  min-width: 0;
  overflow-wrap: anywhere;
}
a.pair-line:hover,
a.pair-line:focus-visible {
  color: var(--ink-2);
}
a.pair-line:hover span {
  text-decoration: underline;
  text-underline-offset: 3px;
}
.go {
  opacity: 0.6;
}
</style>
