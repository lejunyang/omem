<script setup lang="ts">
import { ref, watch } from "vue";
import { get } from "../../../api";
import type { MySkill, MySkillRow } from "../../skills/lib/personal-skills";
import Markdown from "../../../ui/Markdown.vue";
import SideSheet from "../../../ui/SideSheet.vue";
import Skeleton from "../../../ui/Skeleton.vue";

/**
 * 他的技能: a member's own skills, read only, as a line in their row under 设置 → 成员 (the owner's alone:
 * `GET /api/members/:id/skills`). Nothing shows when they have none. A name opens the whole text in a sheet.
 */
const props = defineProps<{ user: string; userName: string }>();
const rows = ref<MySkillRow[] | null>(null);
watch(() => props.user, async (id) => {
  rows.value = null;
  const r = await get<{ skills: MySkillRow[] }>(`/api/members/${encodeURIComponent(id)}/skills`).catch(() => ({ skills: [] }));
  if (id === props.user) rows.value = r.skills;
}, { immediate: true });

const open = ref<string | null>(null);
const full = ref<MySkill | null>(null);
const error = ref("");
const files = ref<Record<string, string>>({});
async function show(name: string) {
  open.value = name; full.value = null; error.value = ""; files.value = {};
  try {
    const s = await get<MySkill>(`/api/members/${encodeURIComponent(props.user)}/skills/${encodeURIComponent(name)}`);
    if (open.value === name) full.value = s;
  } catch (e) {
    if (open.value === name) error.value = (e as Error).message;
  }
}
</script>

<template>
  <div v-if="rows?.length" class="p-line small">
    <span class="p-k">他的技能</span>
    <span class="chips">
      <button v-for="s in rows" :key="s.name" type="button" class="badge chip" :class="{ off: s.status === 'draft' }" :title="`${s.description}${s.status === 'draft' ? '（已停用）' : ''}${s.shadowed ? '（被团队同名技能盖住）' : ''}`" @click="show(s.name)">{{ s.name }}</button>
      <span class="muted">{{ rows.length }} 个，只进为他跑的运行</span>
    </span>
  </div>
  <SideSheet v-if="open" label="成员的个人技能" tag="个人技能" :width="720" @close="open = null">
    <template #head><span class="muted small ellipsis">{{ userName }}的</span></template>
    <Skeleton v-if="!full && !error" variant="lines" :rows="8" />
    <p v-else-if="error" class="muted">{{ error }}</p>
    <article v-else-if="full" class="ms">
      <h2 class="mono">{{ full.name }}</h2>
      <p class="muted">{{ full.description }}<template v-if="full.status === 'draft'"> · 已停用</template><template v-if="full.shadowed"> · 被团队同名技能盖住</template></p>
      <Markdown :source="full.body" compact />
      <p v-if="full.files.length" class="muted small">附带文件：{{ full.files.join("、") }}</p>
    </article>
  </SideSheet>
</template>

<style scoped>
/* The row's line, as MembersSettings draws its others (its scoped styles do not reach in here). */
.p-line { display: grid; grid-template-columns: 64px minmax(0, 1fr); align-items: center; gap: 8px; min-width: 0; }
.p-k { color: var(--muted); }
.p-line > :not(.p-k) { justify-self: start; min-width: 0; max-width: 100%; }
@media (max-width: 640px) { .p-line { grid-template-columns: minmax(0, 1fr); gap: 2px; } }
.chips { display: flex; flex-wrap: wrap; gap: 4px 6px; align-items: center; min-width: 0; }
.chip { display: inline-block; line-height: 20px; cursor: pointer; border: 0; font-family: inherit; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.chip:hover, .chip:focus-visible { color: var(--accent); }
.chip.off { color: var(--muted); }
.ms { display: grid; gap: 10px; min-width: 0; }
.ms h2 { margin: 0; font-size: 18px; overflow-wrap: anywhere; }
.ms p { margin: 0; overflow-wrap: anywhere; }
</style>
