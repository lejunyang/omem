<script setup lang="ts">
import { ref, watch } from "vue";
import { post } from "../../../api";
import { state } from "../../../store";
import SideSheet from "../../../ui/SideSheet.vue";
import Skeleton from "../../../ui/Skeleton.vue";

const spaceName = (id: string) => state.spaces.find(s => s.id === id)?.name ?? id;
const props = defineProps<{ parent: string; token: string; folder: string }>();
const emit = defineEmits<{ close: []; done: [id: string, count: number] }>();
type Preview = { id: string; preview: string; move: number; keep: number; assigned: number; pages: number; memories: number; answers: number; sample: string[] };
const name = ref(props.folder);
const plan = ref<Preview>();
const busy = ref(false);
const error = ref("");
watch(name, () => { plan.value = undefined; error.value = ""; });

async function submit(apply: boolean) {
  if (busy.value || !name.value.trim() || (apply && !plan.value)) return;
  busy.value = true;
  error.value = "";
  try {
    const r = await post<Preview & { applied: boolean }>("/api/lark/kb-home/split", {
      parent: props.parent, token: props.token, name: name.value.trim(), preview: apply ? plan.value?.preview : undefined,
    });
    if (r.applied) emit("done", r.id, r.move);
    else plan.value = r;
  } catch (e) {
    plan.value = undefined;
    error.value = (e as Error).message;
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <SideSheet label="拆出子空间" @close="!busy && emit('close')">
    <template #head><strong>拆出子空间</strong></template>
    <div class="muted small">知识库目录 · {{ folder }}</div>
    <label class="field"><span>子空间名称</span><input v-model="name" class="input" maxlength="80" :disabled="busy" @keydown.enter.prevent="!plan && submit(false)" /></label>
    <div class="small">在「{{ spaceName(parent) }}」下新建项目空间。以后采集的文档按目录归入新空间，另有归属的子目录除外。</div>
    <Skeleton v-if="busy && !plan" :rows="4" />
    <template v-if="plan">
      <strong>从当前空间移入 {{ plan.move }} 份材料</strong>
      <ul v-if="plan.sample.length" class="sample small">
        <li v-for="(title, i) in plan.sample" :key="i" class="ellipsis" :title="title">{{ title }}</li>
        <li v-if="plan.move > plan.sample.length" class="muted">还有 {{ plan.move - plan.sample.length }} 份</li>
      </ul>
      <div v-if="plan.keep || plan.assigned" class="small">
        <span v-if="plan.keep">手动指定或仅私下的 {{ plan.keep }} 份材料保留原位。</span>
        <span v-if="plan.assigned">跳过另有归属的 {{ plan.assigned }} 个子目录。</span>
      </div>
      <div v-if="plan.pages || plan.memories || plan.answers" class="small">引用这些材料的 {{ plan.pages }} 页 Wiki、{{ plan.memories }} 条有效记忆和 {{ plan.answers }} 条回答留在原处，引用跟随原文。</div>
      <div v-else-if="plan.move" class="small muted">暂未发现 Wiki、有效记忆或回答引用这些材料。</div>
      <div class="notice small">成员权限单独设置。只有上级空间权限的成员将无法打开移走的原文。拆分后可在新空间的「材料」里发起整理。</div>
    </template>
    <div v-if="error" role="alert" class="error">{{ error }}</div>
    <template #foot>
      <button class="btn" :disabled="busy" @click="emit('close')">取消</button>
      <button v-if="plan" class="btn primary" :disabled="busy" @click="submit(true)">{{ busy ? "正在拆分…" : "确认拆分" }}</button>
      <button v-else class="btn primary" :disabled="busy || !name.trim()" @click="submit(false)">预览影响</button>
    </template>
  </SideSheet>
</template>

<style scoped>
.sample { margin: 0; list-style: none; min-width: 0; padding: 10px 12px; background: var(--sunken); border-radius: 8px; line-height: 1.9; }
.notice { border-left: 2px solid var(--warn); padding-left: 10px; }
.error { color: var(--danger); }
</style>
