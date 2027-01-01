<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import ProfileFactRow from "./ProfileFactRow.vue";
import Skeleton from "../../../ui/Skeleton.vue";
import { loadProfile, personOfPage } from "../lib/findings-api";
import type { ProfileFact } from "../lib/findings";
import { capAnywhere } from "../../../lib/caps";

/**
 * Under a person card (`personal` → `people/<名字>-<邮箱前缀>`, views/Wiki.vue): the shared profile
 * 整理 wrote about them (docs/v2/context/source-findings.md) — role and team, what they work on, where they are
 * a key person — each with the lines it rests on and “有误”. Shows nothing on a page that is no card
 * or whose person is not known.
 */
const props = defineProps<{ slug: string; space: string }>();

const subject = ref<string | null>(null);
const facts = ref<ProfileFact[]>([]);
const loading = ref(false);
let seq = 0;
async function load() {
  const n = ++seq;
  subject.value = null;
  facts.value = [];
  loading.value = true;
  try {
    const s = await personOfPage(props.slug).catch(() => null);
    if (n !== seq) return;
    subject.value = s;
    if (!s) return;
    const p = await loadProfile(s, props.space).catch(() => null);
    if (n === seq) facts.value = p?.facts ?? [];
  } finally {
    if (n === seq) loading.value = false;
  }
}
watch(() => props.slug, load, { immediate: true });
onBeforeUnmount(() => void ++seq);

const GROUPS = [
  { aspect: "role", label: "角色和团队" },
  { aspect: "works_on", label: "在做什么" },
  { aspect: "key_in", label: "关键人物" },
];
const groups = computed(() => GROUPS.map((g) => ({ ...g, facts: facts.value.filter((f) => f.aspect === g.aspect) })).filter((g) => g.facts.length));
const canMark = computed(() => capAnywhere("memory.write"));
function gone(id: string) {
  facts.value = facts.value.filter((f) => f.id !== id);
}
</script>

<template>
  <section v-if="subject || (loading && slug)" class="person-profile" aria-labelledby="pp-title">
    <h2 id="pp-title" class="section-title">共享画像</h2>
    <Skeleton v-if="loading" variant="lines" :rows="3" />
    <template v-else>
      <p class="hint">整理从群聊里记下的，每条后面是原文；别人看到的是其中他们也能看的几条。</p>
      <p v-if="!groups.length" class="muted small">整理还没有写过这个人的共享画像。</p>
      <dl v-else class="pp">
        <template v-for="g in groups" :key="g.aspect">
          <dt>{{ g.label }}</dt>
          <dd>
            <ProfileFactRow v-for="f in g.facts" :key="f.id" :fact="f" :label="g.aspect === 'key_in' ? f.topic ?? undefined : undefined" :can-mark="canMark && f.canRetract !== false" @gone="gone" />
          </dd>
        </template>
      </dl>
    </template>
  </section>
</template>

<style scoped>
.person-profile { margin-top: 40px; padding-top: 18px; border-top: 1px solid var(--line); display: grid; gap: 8px; min-width: 0; }
.person-profile > p, .section-title { margin: 0; }
.pp { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 8px 14px; margin: 4px 0 0; }
.pp dt { color: var(--muted); font-size: 12.5px; line-height: 22px; }
.pp dd { margin: 0; display: grid; gap: 4px; min-width: 0; }
@media (max-width: 520px) {
  .pp { grid-template-columns: minmax(0, 1fr); gap: 2px; }
  .pp dd { margin-bottom: 8px; }
}
</style>
