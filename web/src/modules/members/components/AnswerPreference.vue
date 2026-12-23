<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { get, put } from "../../../api";
import { kindOn } from "../../../lib/caps";
import { toast } from "../../../store";
import Skeleton from "../../../ui/Skeleton.vue";
import UiSelect from "../../../ui/UiSelect.vue";
import { answerLists } from "../../agent/lib/answer-lists";
import { whyText, type Audience } from "../../agent/lib/answers";

/**
 * 账号页 → 助手怎么回我（`GET/PUT /api/me/answers`，src/kernel/agent/answer/choose.ts）：自己属于哪种人，再补几句要求。
 * 没选时写明现在按哪一种、凭什么。只影响回给自己的话。
 */
type Preference = { audience: string | null; extra: string; effective: { id: string; name: string; why: string } };
const mine = ref<Preference | null>(null);
const audiences = ref<Audience[]>([]);
const extra = ref("");
const error = ref("");
const busy = ref(false);
async function load() {
  error.value = "";
  try {
    const [p, lists] = await Promise.all([get<Preference>("/api/me/answers"), answerLists()]);
    audiences.value = lists.audiences;
    mine.value = p;
    extra.value = p.extra;
  } catch (e) {
    error.value = (e as Error).message;
  }
}
if (kindOn("answers")) onMounted(load);

/** 选的那一种后来被删掉了：照样列出来，不让框里只剩一个英文名。 */
const options = computed(() => {
  const picked = mine.value?.audience, list = audiences.value.map((a) => ({ value: a.id, label: a.name, hint: a.description }));
  const gone = picked && !list.some((o) => o.value === picked) ? [{ value: picked, label: `${picked}（已经删掉了）`, hint: "换一种" }] : [];
  return [{ value: "", label: "不选，让助手判断", hint: "按你画像里的角色，认不出就用默认的" }, ...gone, ...list];
});
const now = computed(() => {
  const { audience, effective } = mine.value!;
  if (audience === effective.id) return audiences.value.find((a) => a.id === audience)?.description ?? "";
  return `现在按“${effective.name}”写：${whyText(effective.why, "你")}。`;
});
async function save(patch: { audience?: string | null; extra?: string }) {
  if (busy.value) return;
  busy.value = true;
  try {
    mine.value = await put<Preference>("/api/me/answers", patch);
    if (patch.extra !== undefined) extra.value = mine.value.extra;
    toast("已保存，下一次回答就按这个写", "ok");
  } catch (e) {
    toast((e as Error).message, "error");
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <template v-if="kindOn('answers')">
    <h2 class="section-title">助手怎么回我</h2>
    <div class="card pad stack">
      <p v-if="error" class="small warn-text">{{ error }}</p>
      <Skeleton v-else-if="!mine" variant="lines" :rows="2" />
      <template v-else>
        <div class="row wrap who">
          <div class="text">
            <span>写给哪种人看</span>
            <span class="muted small">{{ now }}</span>
          </div>
          <UiSelect :model-value="mine.audience ?? ''" size="sm" width="200px" :options="options" :disabled="busy" aria-label="写给哪种人看" @change="(v) => save({ audience: (v as string) || null })" />
        </div>
        <label class="field">
          <span>还有什么要求（可以不写）</span>
          <textarea v-model="extra" class="textarea" rows="2" maxlength="500" placeholder="例如：先说要不要我做什么；数字带上时间段；不要表格" />
        </label>
        <div v-if="extra.trim() !== mine.extra" class="row">
          <button type="button" class="btn sm primary" :disabled="busy" @click="save({ extra: extra.trim() })">保存</button>
          <button type="button" class="btn ghost sm" @click="extra = mine.extra">还原</button>
        </div>
      </template>
    </div>
  </template>
</template>

<style scoped>
.text {
  display: grid;
  gap: 2px;
  flex: 1 1 240px;
  min-width: 0;
}
.textarea {
  min-height: 0;
}
</style>
