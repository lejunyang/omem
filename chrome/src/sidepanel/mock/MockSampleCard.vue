<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { mergeSampledScene, shortTime } from "../../shared/mock/panel/mock-view";
import type { OmemSpace } from "../../shared/omem-client";
import UiButton from "../../shared/ui/controls/UiButton.vue";
import UiInput from "../../shared/ui/controls/UiInput.vue";
import UiNotice from "../../shared/ui/feedback/UiNotice.vue";
import UiSelect from "../../shared/ui/controls/UiSelect.vue";
import { MockCommandError, type MockTabContext } from "../../shared/mock/panel/use-mock-tab";

// “把这一页现在的接口存成一个场景”：Mock 页看得见时后台在采样（每个“方法 + 路径”留最近一次真实响应），
// 这里显示采到几个接口，起个名字，存进当前的集（每个接口加一个“真实”变体、一个开关、一个场景），
// 或者新建一个集（这台浏览器的本地集，或者 omem 上的某个空间）。存进当前集遇到别人先存了一版（409）时给“重新套一次”。

const props = defineProps<{ mock: MockTabContext; url: string; spaces: OmemSpace[]; online: boolean }>();
const emit = defineEmits<{ close: []; saved: [text: string] }>();

const name = ref(`这一页 · ${shortTime(Date.now())}`);
const editable = computed(() => props.mock.currentSet.value && !props.mock.state.value?.preview ? props.mock.currentSet.value : null);
const target = ref<string>(editable.value ? "current" : "local");
const busy = ref(false);
const error = ref("");
const conflict = ref(false);
const count = computed(() => props.mock.view.value?.sampleCount ?? 0);
const host = computed(() => {
  try {
    return new URL(props.url).hostname;
  } catch {
    return "";
  }
});
const targets = computed(() => [
  ...(editable.value ? [{ value: "current", label: `存进「${editable.value.name}」`, hint: editable.value.space ? `v${editable.value.revision + 1}` : "本机" }] : []),
  { value: "local", label: "新建一个集，只在这台浏览器", hint: "本机" },
  ...(props.online ? props.spaces.map((space) => ({ value: "space:" + space.id, label: `新建一个集，存到 ${space.name}`, hint: "omem", group: "omem 上的空间" })) : [])
]);
watch(targets, (list) => {
  if (!list.some((item) => item.value === target.value)) target.value = list[0].value;
});

async function save(): Promise<void> {
  const label = name.value.trim();
  if (!label || busy.value) return;
  busy.value = true;
  error.value = "";
  conflict.value = false;
  try {
    const sampled = await props.mock.command("sampleScene", {});
    if (!sampled.interfaces.length) {
      error.value = "还没采到接口：在页面上点一点、刷新一下，让它发几个请求再存。";
      return;
    }
    if (target.value === "current" && editable.value) {
      const set = await props.mock.command("get", { id: editable.value.id });
      const { content, sceneId } = mergeSampledScene(set.content, sampled, label);
      await props.mock.command("save", { id: set.id, baseRevision: set.revision, data: { name: set.name, sites: set.sites, repo: set.repo, content }, note: `存下这一页的接口：${label}` });
      await props.mock.change({ kind: "scene", setId: set.id, id: sceneId }).catch(() => undefined);
      emit("saved", `存进了「${set.name}」，场景「${label}」已选上`);
    } else {
      const scene = sampled.scenes[0];
      const content = { ...sampled, scenes: scene ? [{ ...scene, label }] : [] };
      const space = target.value.startsWith("space:") ? target.value.slice(6) : null;
      const saved = await props.mock.command("create", { space, data: { name: label, sites: [{ host: host.value }], repo: null, content } });
      await props.mock.change({ kind: "sets", ids: [saved.id] });
      if (scene) await props.mock.change({ kind: "scene", setId: saved.id, id: scene.id }).catch(() => undefined);
      emit("saved", space ? `新建了「${label}」，存在 omem` : `新建了「${label}」，只在这台浏览器`);
    }
  } catch (failure) {
    if (failure instanceof MockCommandError && failure.status === 409) conflict.value = true;
    else error.value = (failure as Error).message;
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <section class="side-card mk-sample" aria-label="把这一页现在的接口存成一个场景" data-testid="mock-sample-card">
    <div class="mk-scene-head">
      <h3>存下这一页的接口</h3>
      <span class="ui-grow" />
      <UiButton size="xs" variant="ghost" icon="x" label="收起" @click="emit('close')" />
    </div>
    <p class="mk-sample-count" data-testid="mock-sample-count">
      采到 <b>{{ count }}</b> 个接口<span v-if="!count">：在页面上点一点或刷新一下，让它发几个请求</span>
    </p>
    <label class="ui-field">
      <span class="ui-field-label">场景名</span>
      <UiInput v-model="name" size="sm" aria-label="场景名" data-testid="mock-sample-name" @enter="save" />
    </label>
    <UiSelect v-model="target" size="sm" :options="targets" aria-label="存到哪里" data-testid="mock-sample-target" />
    <UiNotice v-if="conflict" tone="warn" data-testid="mock-sample-conflict">
      集已经被改过（别人先存了一版）。重新套一次会在新版本上加这个场景，别人的改动都留着。
      <template #actions><UiButton size="xs" :busy="busy" @click="save">重新套一次</UiButton></template>
    </UiNotice>
    <UiNotice v-if="error" tone="danger">{{ error }}</UiNotice>
    <UiButton variant="primary" size="sm" :busy="busy" :disabled="!name.trim()" data-testid="mock-sample-save" @click="save">存成场景</UiButton>
  </section>
</template>
