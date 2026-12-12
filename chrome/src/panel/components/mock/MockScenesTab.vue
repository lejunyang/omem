<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import { nextId } from "../../../shared/mock/panel/mock-view";
import { getStorageItems } from "../../../shared/extension-storage";
import { normalizeUserStateProfiles, USER_STATE_PROFILE_STORAGE_KEY } from "../../../shared/user-state/user-state-profiles";
import { confirmDialog, promptDialog } from "../../../shared/ui/dialog";
import UiButton from "../../../shared/ui/controls/UiButton.vue";
import UiChips from "../../../shared/ui/controls/UiChips.vue";
import UiEmpty from "../../../shared/ui/feedback/UiEmpty.vue";
import UiInput from "../../../shared/ui/controls/UiInput.vue";
import UiSelect from "../../../shared/ui/controls/UiSelect.vue";
import UiTextarea from "../../../shared/ui/controls/UiTextarea.vue";
import type { MockEditor } from "../../use-mock-editor";

// 「场景」页签：左边场景列表，右边编辑——名字、每根维度选哪个取值、开哪些开关、入口地址、一句说明、要用的登录态档案名。
// 场景是侧边栏和 popup 里切的那一项；切场景会把维度和开关整组换成这里写的。

const props = defineProps<{ editor: MockEditor }>();
const { editor } = props;
const content = computed(() => editor.draft.value!.content);
const scene = computed(() => content.value.scenes.find((item) => item.id === editor.selectedScene.value) ?? null);
watch(
  () => [editor.selectedId.value, scene.value] as const,
  () => {
    if (!scene.value) editor.selectedScene.value = content.value.scenes[0]?.id ?? null;
  },
  { immediate: true }
);

/** 登录态档案的名字（DevTools「登录态」页存的）：场景可以写要用哪一份，助手和复现时照着切 */
const profiles = ref<string[]>([]);
onMounted(async () => {
  const items = await getStorageItems(chrome.storage.local, USER_STATE_PROFILE_STORAGE_KEY).catch(() => ({}) as Record<string, unknown>);
  profiles.value = normalizeUserStateProfiles(items[USER_STATE_PROFILE_STORAGE_KEY]).map((profile) => profile.name);
});

async function add(): Promise<void> {
  const label = await promptDialog("新场景叫什么", { placeholder: "例如：代理商看多条退款，其中一条失败", okText: "加上" });
  if (!label?.trim()) return;
  editor.edit((draft) => {
    const id = nextId(draft.content.scenes, "scene");
    draft.content.scenes.push({ id, label: label.trim(), from: { kind: "manual" } });
    editor.selectedScene.value = id;
  });
}
async function remove(): Promise<void> {
  const target = scene.value;
  if (!target || !(await confirmDialog(`删掉场景「${target.label}」？`, { message: "正在用它的标签页会回到默认的组合。保存前都能放弃。", okText: "删掉", danger: true }))) return;
  editor.edit((draft) => draft.content.scenes.splice(draft.content.scenes.indexOf(target), 1));
}
function setText(key: "label" | "entryUrl" | "description" | "loginProfile", value: string): void {
  const target = scene.value;
  if (!target) return;
  editor.edit(() => {
    if (key === "label") target.label = value;
    else if (value.trim()) target[key] = value;
    else delete target[key];
  });
}
function setDimension(dimension: string, value: unknown): void {
  const target = scene.value;
  if (!target) return;
  editor.edit(() => {
    const next = { ...target.dimensions };
    if (typeof value === "string" && value) next[dimension] = value;
    else delete next[dimension];
    if (Object.keys(next).length) target.dimensions = next;
    else delete target.dimensions;
  });
}
function setSwitches(value: unknown): void {
  const target = scene.value;
  if (!target) return;
  editor.edit(() => {
    const list = Array.isArray(value) ? (value as string[]) : [];
    if (list.length) target.switches = list;
    else delete target.switches;
  });
}
</script>

<template>
  <div class="mke-cols is-two" data-testid="mock-scenes">
    <section class="mke-col mke-list" aria-label="场景">
      <div class="mke-scroll">
        <button
          v-for="item in content.scenes"
          :key="item.id"
          type="button"
          class="mke-axis-row"
          :class="{ 'is-on': item.id === editor.selectedScene.value }"
          :data-testid="`mock-scene-${item.id}`"
          @click="editor.selectedScene.value = item.id"
        >
          <b class="ui-ellipsis">{{ item.label }}</b>
          <small class="ui-ellipsis">{{ item.description || [...Object.values(item.dimensions ?? {}), ...(item.switches ?? [])].join(" · ") || "默认组合" }}</small>
        </button>
        <p v-if="!content.scenes.length" class="mke-hint">还没有场景。</p>
      </div>
      <UiButton size="sm" icon="plus" block data-testid="mock-add-scene" @click="add">加一个场景</UiButton>
    </section>
    <section class="mke-col mke-edit" aria-label="场景编辑">
      <UiEmpty v-if="!scene" icon="mock" title="还没有场景">场景是一组维度取值加开关，可以带入口地址和一句说明。侧边栏和 popup 里切的就是它。</UiEmpty>
      <template v-else>
        <div class="mke-variant-head">
          <UiInput class="mke-variant-name" :model-value="scene.label" aria-label="场景名" data-testid="mock-scene-name" @update:model-value="(value) => setText('label', value)" />
          <span class="ui-grow" />
          <UiButton size="sm" variant="danger" @click="remove">删除</UiButton>
        </div>
        <div v-for="dimension in content.dimensions" :key="dimension.id" class="ui-field">
          <span class="ui-field-label">{{ dimension.label }}</span>
          <UiChips
            mode="single"
            allow-empty
            :model-value="scene.dimensions?.[dimension.id] ?? null"
            :options="dimension.values.map((value) => ({ value: value.id, label: value.label }))"
            :aria-label="dimension.label"
            @change="(value) => setDimension(dimension.id, value)"
          />
        </div>
        <div v-if="content.switches.length" class="ui-field">
          <span class="ui-field-label">开关</span>
          <UiChips mode="multi" :model-value="scene.switches ?? []" :options="content.switches.map((item) => ({ value: item.id, label: item.label }))" aria-label="开关" @change="setSwitches" />
        </div>
        <label class="ui-field">
          <span class="ui-field-label">入口地址</span>
          <UiInput :model-value="scene.entryUrl ?? ''" mono placeholder="/admin/refunds 或完整地址" aria-label="入口地址" @update:model-value="(value) => setText('entryUrl', value)" />
        </label>
        <label class="ui-field">
          <span class="ui-field-label">说明</span>
          <UiTextarea :model-value="scene.description ?? ''" :rows="2" placeholder="一句话：这个场景用来看什么" aria-label="说明" @update:model-value="(value) => setText('description', value)" />
        </label>
        <label class="ui-field">
          <span class="ui-field-label">登录态档案</span>
          <UiSelect
            :model-value="scene.loginProfile ?? ''"
            :options="[{ value: '', label: '不指定' }, ...[...new Set([...profiles, ...(scene.loginProfile ? [scene.loginProfile] : [])])].map((name) => ({ value: name, label: name }))]"
            aria-label="登录态档案"
            @change="(value) => setText('loginProfile', String(value))"
          />
        </label>
      </template>
    </section>
  </div>
</template>
