<script setup lang="ts">
import { ref, watch } from "vue";
import { get, post } from "../../../api";
import { confirmDialog } from "../../../lib/dialog";
import { toast } from "../../../store";
import Icon from "../../../ui/Icon.vue";

/**
 * 一件需求的群（GET /api/tracking/-/items/:id/groups）：机器人进去没有，没进去是为什么；一个群都没有时可以让机器人建。
 * 不是团队的需求、没接飞书时服务端给 null，这一块不出现。
 */
type Groups = { groups: { id: string; name: string | null; state: "in" | "waiting" | "out"; text: string }[] } | null;
const props = defineProps<{ itemId: string; title: string; editable: boolean }>();
const emit = defineEmits<{ changed: [] }>();
const found = ref<Groups>(null), error = ref(""), busy = ref(false);
const url = () => `/api/tracking/-/items/${encodeURIComponent(props.itemId)}/groups`;
watch(() => props.itemId, async id => {
  found.value = null; error.value = "";
  try { const got = await get<Groups>(url()); if (id === props.itemId) found.value = got; }
  catch (e) { if (id === props.itemId) error.value = (e as Error).message; }
}, { immediate: true });
async function create() {
  const id = props.itemId;
  if (!await confirmDialog("让机器人建一个需求群？", { message: `群名用“${props.title}”，你当群主，机器人也在里面。别的人由你自己拉进去；群里的消息会归到这件需求所在的空间。`, okText: "建群" })) return;
  busy.value = true;
  try {
    const got = await post<Groups>(url());
    toast("群建好了，去飞书里把相关的人拉进来", "ok");
    if (id === props.itemId) { found.value = got; emit("changed"); }
  } catch (e) { toast((e as Error).message, "error"); }
  finally { busy.value = false; }
}
</script>

<template>
  <section v-if="found || error" class="req-groups" aria-label="需求群">
    <div class="section-title row">需求群<span class="spacer" /><button v-if="editable && found && !found.groups.length" type="button" class="btn ghost sm" :disabled="busy" @click="create"><Icon name="plus" :size="13" />让机器人建一个</button></div>
    <p v-if="error" class="small err" role="alert">没取到需求群：{{ error }}</p>
    <p v-else-if="!found!.groups.length" class="small muted">没有需求群。</p>
    <ul v-else>
      <li v-for="g in found!.groups" :key="g.id"><span class="name">{{ g.name ?? "一个你看不到名字的群" }}</span><span class="small state" :class="g.state">{{ g.text }}</span></li>
    </ul>
  </section>
</template>

<style scoped>
.req-groups { display: grid; gap: 6px; min-width: 0; overflow-wrap: anywhere; }
.req-groups p { margin: 0; }
.err { color: var(--danger); }
ul { margin: 0; padding: 0; list-style: none; display: grid; gap: 4px; }
li { display: flex; flex-wrap: wrap; align-items: baseline; gap: 0 10px; min-width: 0; font-size: 13px; }
.state { color: var(--muted); }
.state.in { color: var(--ok); }
.state.waiting { color: var(--warn); }
</style>
