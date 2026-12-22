<script setup lang="ts">
import { eventOf, spaceName, type SharedRule } from "../lib/rule-access";
import { ACTION_LABEL, TRIGGERS, type Action } from "../lib/rule-model";

defineProps<{ rule: SharedRule }>();
const triggerLabel = (e?: string) => TRIGGERS.find(t => t.value === e)?.label ?? e ?? "—";
const actionLabel = (type: string) => ACTION_LABEL[type as Action["type"]] ?? type;
</script>

<template>
  <div class="page">
    <header class="dh row">
      <strong class="grow ro-name">{{ rule.name }}</strong>
      <span class="badge">只读</span>
      <span class="badge" :class="{ ok: rule.enabled }">{{ rule.enabled ? "开着" : "关着" }}</span>
    </header>
    <p v-if="rule.description" class="note">{{ rule.description }}</p>
    <dl class="ro-facts">
      <dt>范围</dt><dd>{{ spaceName(rule.spaceId) }}</dd>
      <dt>触发</dt><dd>{{ triggerLabel(eventOf(rule)) }}</dd>
      <dt>动作</dt><dd>{{ rule.actions?.map((a, i) => `${i + 1}. ${actionLabel(a.type)}`).join("　") || "—" }}</dd>
    </dl>
    <p class="muted small">这里只显示规则摘要。需要调整时，请联系主人。</p>
  </div>
</template>

<style scoped src="../styles/rules.css"></style>
