<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from "vue";
import { post } from "../../../api";
import { shareBody, shareDefaults, shareErrors, sharedText, shareTargets, type MySkill, type ShareForm } from "../../skills/lib/personal-skills";
import { state, toast } from "../../../store";
import Icon from "../../../ui/Icon.vue";
import UiSelect from "../../../ui/UiSelect.vue";

/**
 * 提给团队 (POST /api/my/skills/:name/share, src/context/skills/skill-share.ts): where it goes, the name and text the
 * team gets (the person's own by default, changed here into the team's version), and a line why. Someone
 * who manages skills sees it become a team skill at once (`applied`); anyone else's waits on 进化.
 */
const props = defineProps<{ skill: MySkill; taken: string[] }>();
const emit = defineEmits<{ close: []; done: [r: { applied: boolean; name: string; where: string }] }>();

const form = ref<ShareForm>(shareDefaults(props.skill));
const targets = computed(() => shareTargets(state.spaces));
const errors = computed(() => shareErrors(form.value, props.taken));
const tried = ref(false);
const busy = ref(false);
const shown = (k: keyof ShareForm) => (tried.value || k === "name" || k === "note" ? errors.value[k] : "");

async function submit() {
  tried.value = true;
  if (busy.value || Object.keys(errors.value).length) return;
  busy.value = true;
  try {
    const r = await post<{ id: string | null; applied: boolean; name: string; where: string }>(`/api/my/skills/${encodeURIComponent(props.skill.name)}/share`, shareBody(form.value, props.skill));
    toast(sharedText(r), "ok");
    emit("done", r);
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
  box.value?.querySelector<HTMLElement>("button, input")?.focus();
});
onBeforeUnmount(() => returnFocus?.focus?.());
</script>

<template>
  <Teleport to="body">
    <div class="sh-scrim" @mousedown.self="emit('close')" @keydown="onKey">
      <form ref="box" class="sh-dialog" role="dialog" aria-modal="true" aria-labelledby="sh-title" @submit.prevent="submit">
        <div class="row">
          <h3 id="sh-title" class="spacer">把「{{ skill.name }}」提给团队</h3>
          <button type="button" class="btn ghost sm icon" aria-label="关闭" @click="emit('close')"><Icon name="x" :size="15" /></button>
        </div>
        <p class="muted small">团队看到的是下面这一份。只和你有关的偏好、例子可以在这里删掉；采纳以后它变成团队技能，你自己那份随之收掉。</p>

        <div class="grid2">
          <div class="field">
            <span>落点</span>
            <UiSelect v-model="form.to" :options="targets" aria-label="落点" />
            <small class="muted">选空间时只有那个空间里的运行用得到</small>
          </div>
          <label class="field">
            <span>团队里用的名字</span>
            <input v-model.trim="form.name" class="input mono" maxlength="48" aria-label="团队里用的名字" />
            <small v-if="shown('name')" class="error">{{ shown("name") }}</small>
          </label>
        </div>
        <label class="field">
          <span>说明</span>
          <input v-model="form.description" class="input" placeholder="做什么、什么时候用" aria-label="说明" />
          <small v-if="shown('description')" class="error">{{ shown("description") }}</small>
        </label>
        <label class="field">
          <span>正文</span>
          <textarea v-model="form.body" class="input mono body" spellcheck="false" aria-label="正文" />
          <small v-if="shown('body')" class="error">{{ shown("body") }}</small>
          <small v-else-if="skill.files.length" class="muted">附带的 {{ skill.files.length }} 个参考文件原样带过去</small>
        </label>
        <label class="field">
          <span>为什么</span>
          <textarea v-model="form.note" class="input" rows="2" maxlength="500" placeholder="一两句：你用它做成了什么，团队里谁也会用到" aria-label="为什么提给团队" />
          <small v-if="shown('note')" class="error">{{ shown("note") }}</small>
        </label>

        <div class="row wrap actions">
          <span class="spacer" />
          <button type="button" class="btn" @click="emit('close')">取消</button>
          <button type="submit" class="btn primary" :disabled="busy">{{ busy ? "正在提交…" : "提给团队" }}</button>
        </div>
      </form>
    </div>
  </Teleport>
</template>

<style scoped>
.sh-scrim {
  position: fixed;
  inset: 0;
  z-index: 60;
  background: rgba(15, 17, 20, 0.36);
  display: flex;
  justify-content: center;
  align-items: flex-start;
  padding: 6vh 16px 16px;
  overflow-y: auto;
}
.sh-dialog {
  width: min(640px, 100%);
  background: var(--panel);
  border: 1px solid var(--line);
  border-radius: 14px;
  box-shadow: var(--shadow-lg);
  padding: 18px 20px;
  display: grid;
  gap: 12px;
  min-width: 0;
}
.sh-dialog p { margin: 0; }
h3 { margin: 0; font-size: 16px; overflow-wrap: anywhere; min-width: 0; }
.grid2 { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 12px; align-items: start; }
.field { display: grid; gap: 4px; min-width: 0; }
.field > span { font-size: 12px; color: var(--ink-2); }
.body { min-height: 200px; max-height: 46vh; resize: vertical; font-size: 13px; line-height: 1.6; }
.error { color: var(--danger); }
.actions { gap: 8px; }
@media (max-width: 560px) {
  .grid2 { grid-template-columns: minmax(0, 1fr); }
  .sh-dialog { padding: 16px; }
}
</style>
