<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { put, type Source } from "../../../api";
import { capIn } from "../../../lib/caps";
import { fmtTime, state, toast } from "../../../store";
import RichText from "../../../ui/RichText.vue";
import UiSegmented from "../../../ui/UiSegmented.vue";

/**
 * 材料详情里聊天的精读档位（`readingTier` of `GET /api/sources/:id`, src/context/sources/intake/reading.ts）：
 * 现在按哪一档读、为什么、今天读了几次、是不是自动降的档、临时档位。固定档位要能编辑这个空间的材料；
 * 临时档位（`readingTemp`，和 set_reading_pace 工具同一份）只给聊天。别的材料没有档位，只写最近一次精读的结果。
 */
export type ReadingTierView = {
  tier: "follow" | "normal" | "digest" | "store";
  reason: string;
  fixed: boolean;
  readsToday: number;
  demoted?: { active: boolean; count: number };
  temporary?: { tier: "follow" | "normal" | "digest"; condition: string | null; reason: string; expiresAt: string; userId: string; runId: string | null } | null;
};
/** 最近一次精读对这一份的结果，或者没读的原因（同一个接口的 `lastIngest`）。聊天带上是哪几行。 */
export type LastIngest = { at: string; runId: string; text: string; lines?: [number, number] };
const props = defineProps<{ source: Source; reading?: ReadingTierView; last?: LastIngest }>();
const emit = defineEmits<{ changed: [] }>();

const TIER_LABEL: Record<ReadingTierView["tier"], string> = { follow: "跟", normal: "常规", digest: "汇总", store: "只入库" };
const pinOptions = [
  { value: "auto", label: "自动", title: "按和你的关系自动定档" },
  { value: "follow", label: "跟", title: "读得最勤" },
  { value: "normal", label: "常规", title: "按常规节奏读" },
  { value: "digest", label: "汇总", title: "攒久一点一起读" },
  { value: "store", label: "只入库", title: "只保存可检索，不精读" },
];
const tempOptions = [
  { value: "follow", label: "跟" },
  { value: "normal", label: "常规" },
  { value: "digest", label: "汇总" },
] as const;

const canPin = computed(() => capIn("sources.edit", props.source.spaceId));
const isChat = computed(() => props.source.kind === "chat");
const pin = computed(() => (props.reading?.fixed ? props.reading.tier : "auto"));
const temp = computed(() => props.reading?.temporary ?? null);
const tempBy = computed(() => {
  const t = temp.value;
  if (!t) return "";
  if (t.runId) return "助手精读时设的";
  return t.userId === state.me?.id ? "你设的" : "成员设的";
});

const busy = ref(false);
async function send(body: Record<string, unknown>, note: string) {
  busy.value = true;
  try {
    await put(`/api/sources/${props.source.id}/attention`, body);
    toast(note, "ok");
    emit("changed");
    return true;
  } catch (e) {
    toast((e as Error).message, "error");
    return false;
  } finally {
    busy.value = false;
  }
}
function setPin(v: string) {
  if (v === pin.value) return;
  void send({ readingTier: v === "auto" ? null : v }, v === "auto" ? "改回自动定档" : `固定为${TIER_LABEL[v as ReadingTierView["tier"]]}`);
}
const cancelTemp = () => send({ readingTemp: null }, "已取消临时档位");

const editing = ref(false);
const draft = ref({ tier: "follow" as "follow" | "normal" | "digest", hours: "24", reason: "", condition: "" });
watch(() => props.source.id, () => {
  editing.value = false;
  draft.value = { tier: "follow", hours: "24", reason: "", condition: "" };
});
const hoursOk = computed(() => {
  const n = Number(draft.value.hours);
  return draft.value.hours.trim() !== "" && Number.isFinite(n) && n > 0 && n <= 168;
});
async function saveTemp() {
  const d = draft.value;
  if (!d.reason.trim()) return toast("写一句为什么", "error");
  if (!hoursOk.value) return toast("时长要在 0 到 168 小时之间", "error");
  const ok = await send({ readingTemp: { tier: d.tier, hours: Number(d.hours), reason: d.reason.trim(), ...(d.condition.trim() ? { condition: d.condition.trim() } : {}) } }, "已设临时档位");
  if (ok) editing.value = false;
}
</script>

<template>
  <div class="reading small">
    <div v-if="reading" class="row wrap gap">
      <span class="muted">精读档位</span>
      <span class="badge" :class="{ accent: reading.tier === 'follow' }">{{ TIER_LABEL[reading.tier] }}</span>
      <span class="reason"><RichText :text="reading.reason" :space="source.spaceId" /></span>
      <span class="muted">今天读了 {{ reading.readsToday }} 次</span>
    </div>
    <div v-if="last" class="note-line">
      <span class="muted">最近一次精读 {{ fmtTime(last.at) }}<template v-if="last.lines">（第 {{ last.lines[0] }}–{{ last.lines[1] }} 行）</template>：</span>{{ last.text }}<span class="muted"> · <RouterLink :to="`/runs/${last.runId}`">看运行</RouterLink></span>
    </div>
    <template v-if="reading">
      <div v-if="reading.demoted?.active" class="note-line warn">连续 {{ reading.demoted.count }} 次读完没有要留的，自动降到汇总；有人 @ 你或有事项牵着它时恢复。</div>
      <div v-else-if="reading.demoted && reading.demoted.count > 0 && reading.tier === 'normal'" class="note-line muted">已连续 {{ reading.demoted.count }} 次读空</div>
      <div v-if="canPin" class="row wrap gap">
        <span class="muted">固定为</span>
        <UiSegmented :model-value="pin" size="sm" aria-label="固定精读档位" :options="pinOptions" @change="setPin" />
      </div>
      <div v-if="temp" class="temp">
        <div class="temp-main">
          <div>临时按 <strong>{{ TIER_LABEL[temp.tier] }}</strong> 读，到 {{ fmtTime(temp.expiresAt) }}<span class="muted"> · {{ tempBy }}<template v-if="temp.runId"> · <RouterLink :to="`/runs/${temp.runId}`">看运行</RouterLink></template></span></div>
          <div v-if="temp.condition" class="temp-line"><span class="muted">条件：</span><RichText :text="temp.condition" :space="source.spaceId" /></div>
          <div class="temp-line"><span class="muted">原因：</span><RichText :text="temp.reason" :space="source.spaceId" /></div>
        </div>
        <button class="btn ghost sm" type="button" :disabled="busy" @click="cancelTemp">取消临时档位</button>
      </div>
      <template v-if="isChat && reading.tier !== 'store'">
        <button v-if="!editing" class="btn ghost sm add" type="button" :aria-expanded="editing" @click="editing = true">{{ temp ? "换一个临时档位" : "临时调档" }}</button>
        <form v-else class="temp-form" @submit.prevent="saveTemp">
          <div class="row wrap gap">
            <span class="muted">按</span>
            <UiSegmented v-model="draft.tier" size="sm" aria-label="临时档位" :options="[...tempOptions]" />
            <span class="muted">读</span>
            <input v-model="draft.hours" class="input sm hours" type="number" inputmode="decimal" min="1" max="168" step="1" aria-label="持续几小时" />
            <span class="muted">小时（最多 168）</span>
          </div>
          <input v-model="draft.reason" class="input sm" maxlength="200" placeholder="为什么（必填），例如：项目 A 这两天上线，群里的消息要及时看" aria-label="为什么调档" />
          <input v-model="draft.condition" class="input sm" maxlength="300" placeholder="只在满足条件时这样读（可选），例如：有人提到上线或回滚" aria-label="条件" />
          <p class="hint">写了条件时，每批新消息先判断是否符合，符合才按这一档读。到时间自动恢复。</p>
          <div class="row wrap gap">
            <span class="spacer" />
            <button class="btn ghost sm" type="button" @click="editing = false">取消</button>
            <button class="btn primary sm" :disabled="busy || !draft.reason.trim() || !hoursOk">设上</button>
          </div>
        </form>
      </template>
    </template>
  </div>
</template>

<style scoped>
.reading {
  margin-top: 10px;
  display: grid;
  gap: 8px;
  min-width: 0;
}
.gap {
  gap: 8px;
}
.reason {
  min-width: 0;
  overflow-wrap: anywhere;
}
.note-line {
  overflow-wrap: anywhere;
}
.note-line.warn {
  color: var(--warn);
}
.temp {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  gap: 8px 12px;
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--accent-soft);
  min-width: 0;
}
.temp-main {
  flex: 1 1 260px;
  display: grid;
  gap: 2px;
  min-width: 0;
  overflow-wrap: anywhere;
}
.temp-form {
  display: grid;
  gap: 6px;
  padding: 10px;
  border: 1px solid var(--line);
  border-radius: 8px;
  min-width: 0;
}
.hours {
  width: 72px;
}
.add {
  justify-self: start;
}
</style>
