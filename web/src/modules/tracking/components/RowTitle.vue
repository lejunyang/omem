<script setup lang="ts">
import { computed } from "vue";
import { state } from "../../../store";
import Icon from "../../../ui/Icon.vue";
import { mainTicket, type Row } from "../lib/overview";

/** 标题链到事项页；打不开事项的人直接到外部单子。 */
const props = defineProps<{ row: Row }>();
const ticket = computed(() => mainTicket(props.row));
const page = computed(() => `/${state.me?.role === "owner" ? "work" : "items"}/${props.row.item.id}`);
</script>

<template>
  <span class="title">
    <router-link v-if="row.item.canOpen" :to="page">{{ row.item.title }}</router-link>
    <a v-else-if="ticket" :href="ticket.link" target="_blank" rel="noreferrer">{{ row.item.title }}</a>{{ " " }}
    <a v-if="ticket" class="out" :href="ticket.link" target="_blank" rel="noreferrer" :title="`在外部系统打开 ${ticket.key}`" :aria-label="`在外部系统打开${ticket.kindLabel} ${ticket.key}`">{{ ticket.key }}<Icon name="external" :size="11" /></a>
  </span>
</template>

<style scoped>
.title { min-width: 0; font-size: 14px; line-height: 1.5; overflow-wrap: anywhere; }
.title > a:first-child { color: var(--ink); font-weight: 550; }
.out { display: inline-flex; align-items: center; gap: 3px; font-size: 12px; color: var(--muted); }
</style>
