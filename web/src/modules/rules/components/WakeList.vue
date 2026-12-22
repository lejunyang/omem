<script setup lang="ts">
import Icon from "../../../ui/Icon.vue";
import { fmtTime } from "../../../store";
import type { Wake } from "../lib/rule-access";

defineProps<{ wakes: Wake[]; selected?: string }>();
const emit = defineEmits<{ pick: [id: string]; cancel: [wake: Wake] }>();
</script>

<template>
  <div v-for="w in wakes" :key="w.id" class="li wake" :class="{ on: w.id === selected }">
    <button class="grow pick" type="button" @click="emit('pick', w.id)">
      <div class="row"><span class="badge">{{ w.kind === "timed" ? "定时" : "消息" }}</span><span class="muted small ellipsis">{{ w.setBy.agent }}</span></div>
      <div class="small clamp">{{ w.note }}</div>
      <div class="muted small clamp">{{ w.kind === "timed" ? `${fmtTime(w.at!)} 唤醒` : `${w.detail} · ${fmtTime(w.expiresAt!)} 失效` }}</div>
    </button>
    <button class="btn ghost sm icon" :title="`取消唤醒：${w.note}`" @click="emit('cancel', w)"><Icon name="x" :size="14" /></button>
  </div>
</template>

<style scoped src="../styles/rules.css"></style>
