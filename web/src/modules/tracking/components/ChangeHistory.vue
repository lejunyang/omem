<script setup lang="ts">
import { fmtTime, relTime } from "../../../store";
import Icon from "../../../ui/Icon.vue";
import SetCard from "../../settings/components/SetCard.vue";
import { changeText, type Change, type Names } from "../lib/settings";

/** 最近 5 次修改。同一处后来又改过的不给撤回：写回去会盖掉后来的改动。 */
defineProps<{ changes: Change[]; names: Names; busy: boolean }>();
const emit = defineEmits<{ undo: [change: Change] }>();
</script>

<template>
  <SetCard title="最近的修改">
    <p v-if="!changes.length" class="set-link muted">还没改过。</p>
    <ol v-else class="set-pad versions">
      <li v-for="c in changes" :key="c.id" class="version" :class="{ past: !c.undoable }">
        <div class="v-head">
          <span class="small muted" :title="fmtTime(c.at)">{{ relTime(c.at) }} · {{ c.by.name }}</span>
          <span v-if="!c.undoable" class="badge">后来又改过</span>
          <span class="spacer" />
          <button v-if="c.undoable" class="btn ghost sm" type="button" :disabled="busy" @click="emit('undo', c)"><Icon name="history" :size="13" />撤回这次修改</button>
        </div>
        <p class="what">{{ changeText(c, names) }}</p>
      </li>
    </ol>
  </SetCard>
</template>

<style scoped>
.versions { margin: 0; gap: 0; list-style: none; }
.version { display: grid; gap: 2px; padding: 7px 0; min-width: 0; }
.version + .version { border-top: 1px dashed var(--line); }
.v-head { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; min-width: 0; }
.what { margin: 0; font-size: 13px; }
.past .what { color: var(--muted); }
</style>
