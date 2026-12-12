<script setup lang="ts">
import { computed, ref } from "vue";
import { useRouter } from "vue-router";
import { del, post, put, type Memory } from "../../../api";
import EvolutionFeed from "../../improve/components/EvolutionFeed.vue";
import { confirmDialog } from "../../../lib/dialog";
import { fmtTime, relTime, toast } from "../../../store";
import ChipPicker from "../../../ui/ChipPicker.vue";
import Icon from "../../../ui/Icon.vue";
import MemoryCard from "../../memory/components/MemoryCard.vue";

/**
 * What a profile (agent spec or built-in role) has learned and how it is evolving: its mounted
 * skills, its own memories, its use, and 进化 narrowed to it (EvolutionFeed: what its reviews changed
 * and proposed, with 撤回 / 采纳 / 不要), then the history of its own file.
 */
export type SkillReplay = { wins: number; losses: number; adopted: boolean };
type Counts = { positive: number; negative: number; ack: number; neutral: number };
export type Proposal = { replay?: SkillReplay; id: string; kind: "prompt" | "skill" | "settings"; title: string; body: string; reason: string; status: string; createdAt: string; runId: string | null };
export type ProfileDetail = {
  kind: "spec" | "role";
  skills: { name: string; description: string; status: string; replay?: SkillReplay }[];
  availableSkills: { name: string; description: string; status: string }[];
  memories: Memory[];
  proposals: Proposal[];
  usage: {
    runs30d: Record<string, number>;
    lastRun: { id: string; at: string; status: string } | null;
    recalls30d: number;
    recallHits30d: number;
    lastReviewAt: string | null;
    /** Emoji reactions on what its runs sent in Feishu (30 days). */
    feedback30d?: { owner: Counts; others: Counts; guests: Counts } | null;
  };
  history: { hash: string; at: string; message: string }[];
};

const props = defineProps<{ name: string; detail: ProfileDetail; currentPrompt?: string }>();
const emit = defineEmits<{ changed: [] }>();
const router = useRouter();

const skillNames = computed(() => props.detail.skills.map((s) => s.name));
const missing = computed(() => props.detail.skills.filter((s) => s.status === "missing").map((s) => s.name));
const skillOptions = computed(() => props.detail.availableSkills.map((s) => ({ value: s.name, hint: `${s.status === "draft" ? "（草稿）" : ""}${s.description}` })));
async function setSkills(next: string[]) {
  const add = next.filter((x) => !skillNames.value.includes(x));
  const remove = skillNames.value.filter((x) => !next.includes(x));
  try {
    await put(`/api/profiles/${encodeURIComponent(props.name)}/skills`, { add, remove });
    toast(add.length ? `已挂载 ${add.join("、")}` : `已移除 ${remove.join("、")}`, "ok");
    emit("changed");
  } catch (e) {
    toast((e as Error).message, "error");
  }
}

async function forget(m: Memory) {
  if (!(await confirmDialog("撤回这条专属记忆？", { message: m.content, okText: "撤回", danger: true }))) return;
  await del(`/api/memories/${m.id}?reason=${encodeURIComponent("网页撤回档案专属记忆")}`);
  toast("已撤回", "ok");
  emit("changed");
}

const reviewing = ref(false);
async function review() {
  reviewing.value = true;
  try {
    const r = await post<{ id: string }>(`/api/profiles/${encodeURIComponent(props.name)}/review`);
    toast("已开始复盘，完成后改动出现在这里", "ok", `#/runs/${r.id}`);
  } catch (e) {
    toast((e as Error).message, "error");
  } finally {
    reviewing.value = false;
  }
}
const runs = computed(() => Object.values(props.detail.usage.runs30d).reduce((a, b) => a + b, 0));
const fb = computed(() => props.detail.usage.feedback30d ?? null);
</script>

<template>
  <div class="learning">
    <section class="block">
      <div class="block-head">
        <h3>挂载技能</h3>
        <span class="muted small">可复用的做法；它做对应的事前会先读。点名字查看与编辑</span>
      </div>
      <p v-for="s in detail.skills.filter((s) => s.replay)" :key="s.name" class="small muted">{{ s.name }} · 复盘 {{ s.replay!.wins }} 胜 {{ s.replay!.losses }} 负<span v-if="s.replay!.adopted"> · 回放后采纳</span></p>
      <ChipPicker :model-value="skillNames" :options="skillOptions" :missing="missing" add-label="＋ 挂载技能" openable @update:model-value="setSkills" @open="(n) => router.push({ path: '/agents', query: { tab: 'skills', name: n } })" />
    </section>

    <section class="block">
      <div class="block-head">
        <h3>专属记忆 <span class="count">{{ detail.memories.length }}</span></h3>
        <span class="muted small">只有它看得到的偏好与经验；共享记忆在「记忆」页</span>
      </div>
      <div v-if="detail.memories.length" class="mems">
        <MemoryCard v-for="m in detail.memories" :key="m.id" :m="m" compact @retract="forget($event)" />
      </div>
      <p v-else class="muted small">还没有。你纠正它的做法后，助理用 <code>remember(agent="{{ name }}")</code> 记在这里；夜里的复盘也会从它的运行里整理。</p>
    </section>

    <section class="block">
      <div class="block-head">
        <h3>进化</h3>
        <span class="spacer" />
        <button class="btn sm" :disabled="reviewing" @click="review"><Icon name="refresh" :size="13" />立即复盘</button>
      </div>
      <div class="stats small">
        <span v-if="detail.kind === 'spec'">近 30 天运行 <b>{{ runs }}</b><template v-if="detail.usage.runs30d.failed"> · 失败 {{ detail.usage.runs30d.failed }}</template></span>
        <span>专属记忆被召回 <b>{{ detail.usage.recalls30d }}</b> 次 · 用上 {{ detail.usage.recallHits30d }}</span>
        <span v-if="detail.usage.lastRun">上次运行 <router-link :to="`/runs/${detail.usage.lastRun.id}`">{{ relTime(detail.usage.lastRun.at) }}</router-link></span>
        <span>上次复盘 {{ detail.usage.lastReviewAt ? relTime(detail.usage.lastReviewAt) : "还没有" }}</span>
        <span v-if="fb" :title="'确认类表情（OK、DONE、+1…）只表示收到，不算好坏'">你的表情 正面 <b>{{ fb.owner.positive }}</b> · 负面 <b>{{ fb.owner.negative }}</b> · 确认 {{ fb.owner.ack }}</span>
        <span v-if="fb && (fb.others.positive + fb.others.negative + fb.guests.positive + fb.guests.negative)" class="muted">其他人 正面 {{ fb.others.positive + fb.guests.positive }} · 负面 {{ fb.others.negative + fb.guests.negative }}</span>
      </div>
      <p class="muted small">每晚复盘最近有纠正、失败或收到表情的档案：经验和偏好直接记成它的专属记忆（经过检查和复核）；复盘提的技能改动直接生效，改了什么列在下面，7 天内可以撤回；提示词和设置的改动等你采纳，14 天没处理会过期。</p>
      <EvolutionFeed :key="name" :profile="name" short @changed="emit('changed')" />
      <details v-if="detail.history.length" class="history">
        <summary class="small">档案文件的修改历史</summary>
        <div v-for="c in detail.history" :key="c.hash" class="small hist-line mono"><span class="muted">{{ fmtTime(c.at) }}</span> {{ c.message }}</div>
      </details>
    </section>
  </div>
</template>

<style scoped>
.learning {
  display: grid;
  gap: 12px;
}
.block {
  border: 1px solid var(--line);
  border-radius: 10px;
  padding: 12px 14px;
  display: grid;
  gap: 8px;
  min-width: 0;
}
.block-head {
  display: flex;
  align-items: baseline;
  gap: 10px;
  flex-wrap: wrap;
}
.block-head h3 {
  margin: 0;
  font-size: 14px;
}
.count {
  color: var(--muted);
  font-weight: 400;
}
.mems {
  display: grid;
  max-height: 360px;
  overflow-y: auto;
}
.mems :deep(.mem) {
  padding: 8px 0;
}
.stats {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 16px;
  color: var(--ink-2);
}
.hist-line {
  padding: 2px 0;
}
.grow {
  flex: 1;
  min-width: 0;
}
</style>
