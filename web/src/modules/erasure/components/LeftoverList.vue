<script setup lang="ts">
import { computed } from "vue";
import { state } from "../../../store";
import { leftover, type Leftover } from "../lib/erasure";

/** 清不掉的，一行一处：是什么、在哪、能做什么。看影响页和回执用同一份。 */
const props = defineProps<{ rows: Leftover[] }>();
const said = computed(() => props.rows.map((b) => ({ what: b.what, ...leftover(b, state.me?.role === "owner") })));
</script>

<template>
  <ul class="left">
    <li v-for="b in said" :key="b.what"><strong>{{ b.title }}</strong><span class="small muted">{{ b.where }}<template v-if="b.how">。{{ b.how }}</template></span></li>
  </ul>
</template>

<style scoped>
.left { list-style: none; margin: 0; padding: 0; min-width: 0; }
li { display: grid; gap: 1px; padding: 9px 0; overflow-wrap: anywhere; }
li + li { border-top: 1px solid var(--line); }
strong { font-size: 14px; font-weight: 550; }
</style>
