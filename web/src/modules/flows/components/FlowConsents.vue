<script setup lang="ts">
import { onMounted, ref } from "vue";
import { del, get } from "../../../api";
import { toast } from "../../../store";

/** 我答应过以后都自动开始的流程（src/loops/flows/team/consent.ts），能收回；一份都没有时不出现。 */
type Agreed = { id: string; name: string; current: boolean };
const list = ref<Agreed[]>([]), busy = ref(false), error = ref("");
onMounted(async () => { try { list.value = await get<Agreed[]>("/api/flows/agreed"); } catch (e) { error.value = (e as Error).message; } });
async function takeBack(a: Agreed) {
  busy.value = true;
  try { list.value = await del<Agreed[]>(`/api/flows/agreed/${encodeURIComponent(a.id)}`); toast(`收回了，「${a.name}」下次先问你`, "ok"); }
  catch (e) { toast((e as Error).message, "error"); }
  finally { busy.value = false; }
}
</script>

<template>
  <p v-if="error" class="error small" role="alert">没取到你答应过自动开始的流程：{{ error }}</p>
  <section v-else-if="list.length" class="stack">
    <h2 class="section-title" data-nav="自动开始的流程">不用问我就自动开始的流程</h2>
    <p class="muted small note">团队打开“定级以后自己开始流程”后，我的事定了级，就用我的身份按这些流程开始。已经在走的不受影响。</p>
    <div class="card pad stack">
      <div v-for="a in list" :key="a.id" class="row wrap agreed">
        <div class="what">
          <router-link :to="{ path: '/flows', query: { flow: a.id } }">{{ a.name }}</router-link>
          <span v-if="!a.current" class="muted small">流程里 AI 的步骤后来改过，下次会再问你</span>
        </div>
        <span class="spacer" />
        <button type="button" class="btn ghost sm" :disabled="busy" @click="takeBack(a)">收回</button>
      </div>
    </div>
  </section>
</template>

<style scoped>
.note { margin: -4px 0 0; max-width: 62ch; }
.agreed + .agreed { border-top: 1px solid var(--line); padding-top: 6px; }
.what { display: grid; gap: 2px; min-width: 0; overflow-wrap: anywhere; }
.error { color: var(--danger); }
</style>
