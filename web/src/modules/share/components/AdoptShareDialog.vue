<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from "vue";
import { post } from "../../../api";
import { adoptPatch, shareErrors, shareTargets, type ShareContent } from "../../skills/lib/personal-skills";
import { state, toast } from "../../../store";
import Icon from "../../../ui/Icon.vue";
import UiSelect from "../../../ui/UiSelect.vue";

/**
 * 改一下再采纳: a skill someone offered to the team, taken in with another name, text or place
 * (`POST /api/profile-proposals/:id/apply` with what changed, src/kernel/proposals/proposals.ts shareChange).
 */
const props = defineProps<{ proposal: string; content: ShareContent; who: string }>();
const emit = defineEmits<{ close: []; done: [] }>();

const form = ref({ to: props.content.to === "*" ? "all" : props.content.to, name: props.content.name, description: props.content.description, body: props.content.body });
const targets = computed(() => shareTargets(state.spaces));
const errors = computed(() => shareErrors({ ...form.value, note: "" }));
const busy = ref(false);
async function submit() {
  if (busy.value || Object.keys(errors.value).length) return;
  busy.value = true;
  try {
    await post(`/api/profile-proposals/${encodeURIComponent(props.proposal)}/apply`, adoptPatch(props.content, form.value));
    toast(`已采纳，「${form.value.name.trim()}」成了团队技能，已告诉${props.who}`, "ok");
    emit("done");
  } catch (e) {
    toast((e as Error).message, "error");
  } finally {
    busy.value = false;
  }
}

const box = ref<HTMLElement | null>(null);
let returnFocus: HTMLElement | null = null;
function onKey(e: KeyboardEvent) {
  if (e.key === "Escape" && !e.defaultPrevented) (e.preventDefault(), emit("close"));
}
onMounted(async () => {
  returnFocus = document.activeElement as HTMLElement | null;
  await nextTick();
  box.value?.querySelector<HTMLElement>("input")?.focus();
});
onBeforeUnmount(() => returnFocus?.focus?.());
</script>

<template>
  <Teleport to="body">
    <div class="ad-scrim" @mousedown.self="emit('close')" @keydown="onKey">
      <form ref="box" class="ad-dialog" role="dialog" aria-modal="true" aria-labelledby="ad-title" @submit.prevent="submit">
        <div class="row">
          <h3 id="ad-title" class="spacer">改一下再采纳</h3>
          <button type="button" class="btn ghost sm icon" aria-label="关闭" @click="emit('close')"><Icon name="x" :size="15" /></button>
        </div>
        <p class="muted small">{{ who }}提的「{{ content.name }}」。改好后按这一份变成团队技能，{{ who }}自己那份收掉，并告诉他。</p>
        <div class="grid2">
          <div class="field">
            <span>落点</span>
            <UiSelect v-model="form.to" :options="targets" aria-label="落点" />
          </div>
          <label class="field">
            <span>名字</span>
            <input v-model.trim="form.name" class="input mono" maxlength="48" aria-label="名字" />
            <small v-if="errors.name" class="error">{{ errors.name }}</small>
          </label>
        </div>
        <label class="field">
          <span>说明</span>
          <input v-model="form.description" class="input" aria-label="说明" />
          <small v-if="errors.description" class="error">{{ errors.description }}</small>
        </label>
        <label class="field">
          <span>正文</span>
          <textarea v-model="form.body" class="input mono body" spellcheck="false" aria-label="正文" />
          <small v-if="errors.body" class="error">{{ errors.body }}</small>
        </label>
        <div class="row wrap actions">
          <span class="spacer" />
          <button type="button" class="btn" @click="emit('close')">取消</button>
          <button type="submit" class="btn primary" :disabled="busy || !!Object.keys(errors).length">{{ busy ? "正在采纳…" : "采纳" }}</button>
        </div>
      </form>
    </div>
  </Teleport>
</template>

<style scoped>
.ad-scrim { position: fixed; inset: 0; z-index: 60; background: rgba(15, 17, 20, 0.36); display: flex; justify-content: center; align-items: flex-start; padding: 6vh 16px 16px; overflow-y: auto; }
.ad-dialog { width: min(680px, 100%); background: var(--panel); border: 1px solid var(--line); border-radius: 14px; box-shadow: var(--shadow-lg); padding: 18px 20px; display: grid; gap: 12px; min-width: 0; }
.ad-dialog p { margin: 0; overflow-wrap: anywhere; }
h3 { margin: 0; font-size: 16px; }
.grid2 { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 12px; align-items: start; }
.field { display: grid; gap: 4px; min-width: 0; }
.field > span { font-size: 12px; color: var(--ink-2); }
.body { min-height: 240px; max-height: 50vh; resize: vertical; font-size: 13px; line-height: 1.6; }
.error { color: var(--danger); }
.actions { gap: 8px; }
@media (max-width: 560px) { .grid2 { grid-template-columns: minmax(0, 1fr); } .ad-dialog { padding: 16px; } }
</style>
