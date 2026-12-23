<script setup lang="ts">
import { computed, ref } from "vue";
import { useRouter } from "vue-router";
import { post } from "../../../api";
import { toast } from "../../../store";
import SideSheet from "../../../ui/SideSheet.vue";
import { ERASE_KIND } from "../lib/erasure";

/** 申请删别人采的一份材料（提议种类 erase-request，src/context/erasure/request.ts）：写理由，交给材料所在空间的管理者或那个空间的主人定。 */
const props = defineProps<{ source: string; title: string; chat: boolean; /** 聊天里选中的几条，从第几行到第几行。 */ lines?: [number, number] }>();
const emit = defineEmits<{ close: []; sent: [] }>();
const router = useRouter();
const reason = ref(""), busy = ref(false), failed = ref("");
const what = computed(() => (!props.chat ? "整份材料" : props.lines ? (props.lines[0] === props.lines[1] ? `第 ${props.lines[0]} 行` : `第 ${props.lines[0]} 到 ${props.lines[1]} 行`) : "你说的和提到你的那几行"));
async function send() {
  busy.value = true;
  failed.value = "";
  try {
    await post("/api/proposals", { kind: ERASE_KIND, input: { source: props.source, reason: reason.value.trim(), ...(props.lines ? { lines: props.lines } : {}) } });
    toast("申请交上去了，有答复会通知你", "ok");
    emit("sent");
    emit("close");
    void router.push({ path: "/account", query: { section: "mine", tab: "log", list: "requests" } });
  } catch (e) {
    failed.value = (e as Error).message;
  }
  busy.value = false;
}
</script>

<template>
  <SideSheet label="申请删除" tag="申请删除" :width="480" @close="emit('close')">
    <form class="ask" @submit.prevent="send">
      <dl>
        <dt class="small muted">材料</dt><dd>{{ title }}</dd>
        <dt class="small muted">删哪些</dt><dd>{{ what }}</dd>
      </dl>
      <label class="field">
        <span>为什么要删</span>
        <textarea v-model="reason" class="textarea" rows="4" maxlength="500" placeholder="比如：这段是私下说的，不想留在团队空间里" />
      </label>
      <p class="small muted none">这份是别人采进来的，由管这个空间的人决定；在别人的个人空间里，就由他本人决定。对方看得到是哪份材料、哪几行、你写的理由和会影响几处。里面有你说的话、或者写到你，才能申请。</p>
      <p v-if="failed" class="small bad none" role="alert">{{ failed }}</p>
      <div class="row"><button class="btn primary" :disabled="busy || !reason.trim()">{{ busy ? "正在提交…" : "交上去" }}</button></div>
    </form>
  </SideSheet>
</template>

<style scoped>
.ask { display: grid; gap: 14px; min-width: 0; }
dl { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 6px 14px; margin: 0; align-items: baseline; }
dd { margin: 0; font-size: 14px; overflow-wrap: anywhere; }
.none { margin: 0; }
.bad { color: var(--danger); }
</style>
