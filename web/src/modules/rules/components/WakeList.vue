<script setup lang="ts">
import Icon from "../../../ui/Icon.vue";
import { fmtTime } from "../../../store";
import { WAKE_KIND, type Wake } from "../lib/rule-access";

defineProps<{ wakes: Wake[]; selected?: string }>();
const when = (w: Wake) => w.kind === "timed" ? `${fmtTime(w.at!)} 唤醒`
  : w.script ? `${w.detail} · ${w.script.keep ? "盯到" : "最晚"} ${fmtTime(w.expiresAt!)}` : `${w.detail} · ${fmtTime(w.expiresAt!)} 失效`;
const emit = defineEmits<{ pick: [id: string]; cancel: [wake: Wake] }>();
</script>

<template>
  <div v-for="w in wakes" :key="w.id" class="li wake" :class="{ on: w.id === selected }">
    <button class="grow pick" type="button" @click="emit('pick', w.id)">
      <div class="row"><span class="badge">{{ WAKE_KIND[w.kind] }}</span><span class="muted small ellipsis">{{ w.setBy.agent }}</span></div>
      <div class="small clamp">{{ w.note }}</div>
      <div class="muted small clamp">{{ when(w) }}</div>
    </button>
    <button class="btn ghost sm icon" :title="`取消唤醒：${w.note}`" @click="emit('cancel', w)"><Icon name="x" :size="14" /></button>
  </div>
</template>

<style scoped src="../styles/rules.css"></style>
