<script setup lang="ts">
import { ref } from "vue";
import { post } from "../../../api";
import { confirmDialog } from "../../../lib/dialog";
import { toast } from "../../../store";

/** 自动归过来的一份还给原来的人（src/context/sources/intake/homing.ts 的 giveBack）：材料页和“从个人空间归位”共用。 */
const props = defineProps<{ id: string; title: string; person: string }>();
const emit = defineEmits<{ done: [] }>();
const busy = ref(false);
async function giveBack() {
  const message = `它会移到${props.person}的个人空间，不再留在这里；正文和已有的引用不变，之后也不再自动移动它。`;
  if (!(await confirmDialog(`把「${props.title}」还给${props.person}？`, { message, okText: "还过去" }))) return;
  busy.value = true;
  try {
    await post("/api/archive/homing/return", { id: props.id });
    toast(`已还给${props.person}`, "ok");
    emit("done");
  } catch (e) { toast((e as Error).message, "error"); }
  finally { busy.value = false; }
}
</script>

<template>
  <button class="btn sm" type="button" :disabled="busy" @click="giveBack">还给{{ person }}</button>
</template>
