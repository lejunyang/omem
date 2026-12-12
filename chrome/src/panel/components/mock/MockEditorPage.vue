<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted } from "vue";
import { useOmem } from "../../../sidepanel/use-omem";
import { promptDialog } from "../../../shared/ui/dialog";
import UiBadge from "../../../shared/ui/feedback/UiBadge.vue";
import UiButton from "../../../shared/ui/controls/UiButton.vue";
import UiEmpty from "../../../shared/ui/feedback/UiEmpty.vue";
import UiNotice from "../../../shared/ui/feedback/UiNotice.vue";
import UiSelect from "../../../shared/ui/controls/UiSelect.vue";
import UiSkeleton from "../../../shared/ui/feedback/UiSkeleton.vue";
import UiTabs from "../../../shared/ui/controls/UiTabs.vue";
import { type MockEditor, type MockEditorTab, NEW_SET, type RealResponse } from "../../use-mock-editor";
import MockAxesTab from "./MockAxesTab.vue";
import MockHistoryTab from "./MockHistoryTab.vue";
import MockInterfacesTab from "./MockInterfacesTab.vue";
import MockScenesTab from "./MockScenesTab.vue";

// DevTools 面板的「Mock」页（稿子 panel-mock*，设计说明第 4 节）：顶栏选集、用在哪些站点、没保存的改动数、放弃、
// 保存为新版本（带上一版的版本号，对不上就是冲突）；页签 接口 / 维度、开关和流程 / 场景 / 历史。
// 编辑状态在 use-mock-editor.ts（App 里建一次），切到别的页再回来草稿还在；关掉 DevTools 前有没保存的改动会提醒。

const props = defineProps<{ editor: MockEditor; realResponses: () => Promise<RealResponse[]> }>();
const { editor } = props;
const { mock } = editor;
const omem = useOmem();

const setOptions = computed(() => {
  const list = mock.sets.value.map((set) => ({
    value: set.id,
    label: set.name,
    hint: set.space === null ? "本机" : set.revision ? `空间 ${omem.spaces.value.find((space) => space.id === set.space)?.name ?? set.space}` : "助手的提议（试用中）",
    disabled: set.revision === 0
  }));
  if (editor.drafts.value.has(NEW_SET)) list.push({ value: NEW_SET, label: editor.drafts.value.get(NEW_SET)!.draft.name, hint: "还没存", disabled: false });
  return [...list, { value: "__create__", label: "＋ 新建一个集", hint: "", disabled: false }];
});
function chooseSet(id: string): void {
  if (id === "__create__") editor.createNew();
  else void editor.open(id);
}
const sitesText = computed(() => editor.draft.value?.sites.map((site) => site.host + (site.pathPrefix && site.pathPrefix !== "/" ? site.pathPrefix : "")).join("、") ?? "");
const isNew = computed(() => editor.selectedId.value === NEW_SET);
const nextRevision = computed(() => (editor.base.value ? editor.base.value.revision + 1 : 1));
const spaceOptions = computed(() => [{ value: "", label: "只在这台浏览器" }, ...omem.spaces.value.map((space) => ({ value: space.id, label: `存到 ${space.name}`, group: "omem 上的空间" }))]);
const tabs = computed(() => [
  { value: "interfaces" as const, label: "接口", count: editor.draft.value?.content.interfaces.length ?? 0, testid: "mock-tab-interfaces" },
  { value: "axes" as const, label: "维度、开关和流程", testid: "mock-tab-axes" },
  { value: "scenes" as const, label: "场景", count: editor.draft.value?.content.scenes.length ?? 0, testid: "mock-tab-scenes" },
  { value: "history" as const, label: "历史", testid: "mock-tab-history" }
]);

/** 改名字和站点：站点一行一个“主机[路径前缀]”，用顿号或逗号分开 */
async function editSites(): Promise<void> {
  const value = await promptDialog("用在哪些站点", { value: sitesText.value, placeholder: "shop.example.test、*.staging.example.test/admin", okText: "改好了" });
  if (value === null) return;
  const sites = value
    .split(/[、,，\s]+/)
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => {
      const slash = item.indexOf("/");
      return slash > 0 ? { host: item.slice(0, slash), pathPrefix: item.slice(slash) } : { host: item };
    });
  editor.edit((draft) => (draft.sites = sites));
}
async function editName(): Promise<void> {
  const value = await promptDialog("集的名字", { value: editor.draft.value?.name ?? "", okText: "改好了" });
  if (value?.trim()) editor.edit((draft) => (draft.name = value.trim()));
}

// 关掉 DevTools（或刷新面板）前有没保存的改动：浏览器自己的“离开此页”提示
const beforeUnload = (event: BeforeUnloadEvent) => {
  if (editor.dirtyTotal.value) event.preventDefault();
};
onMounted(() => window.addEventListener("beforeunload", beforeUnload));
onBeforeUnmount(() => window.removeEventListener("beforeunload", beforeUnload));
</script>

<template>
  <section class="pn-page mke" data-testid="panel-mock-page">
    <header class="pn-bar mke-bar">
      <UiSelect
        class="mke-setpick"
        icon="mock"
        :model-value="editor.selectedId.value ?? ''"
        :options="setOptions"
        placeholder="选一个集"
        aria-label="编辑哪个集"
        data-testid="mock-editor-set"
        @change="(id) => chooseSet(String(id))"
      />
      <template v-if="editor.draft.value">
        <button type="button" class="mke-name ui-link" title="改集的名字" @click="editName">改名</button>
        <button type="button" class="mke-sites ui-ellipsis" :title="`用在 ${sitesText}（点一下修改）`" data-testid="mock-editor-sites" @click="editSites">用在 {{ sitesText || "（还没写站点）" }}</button>
      </template>
      <span class="ui-grow" />
      <UiBadge v-if="editor.dirty.value" tone="warn" data-testid="mock-editor-dirty">{{ editor.dirty.value }} 处没保存</UiBadge>
      <UiSelect v-if="isNew" v-model="editor.newSpace.value" class="mke-auto" size="sm" :options="spaceOptions" aria-label="存到哪里" data-testid="mock-editor-space" />
      <UiButton v-if="editor.draft.value" size="sm" variant="ghost" icon="undo" :disabled="!editor.dirty.value" data-testid="mock-editor-discard" @click="editor.discard()">放弃</UiButton>
      <UiButton
        v-if="editor.draft.value"
        size="sm"
        variant="primary"
        :busy="editor.saving.value"
        :disabled="!editor.dirty.value"
        data-testid="mock-editor-save"
        :title="isNew ? '' : `保存成第 ${nextRevision} 版；别人先存了一版时会提示冲突`"
        @click="editor.save()"
      >{{ isNew ? "存下来" : `保存为 v${nextRevision}` }}</UiButton>
    </header>

    <div class="mke-notices">
      <UiNotice v-if="editor.conflict.value" tone="warn" data-testid="mock-editor-conflict">
        集已经被改过：omem 上现在是第 {{ editor.conflict.value.revision }} 版{{ editor.conflict.value.updatedBy ? `（${editor.conflict.value.updatedBy} 存的）` : "" }}。重新套一次会以它为底，把你的改动搬上去，你没动的项用新版的。
        <template #actions>
          <UiButton size="xs" variant="primary" data-testid="mock-editor-rebase" @click="editor.rebase()">重新套一次</UiButton>
          <UiButton size="xs" @click="editor.conflict.value = null">先不管</UiButton>
        </template>
      </UiNotice>
      <UiNotice v-if="editor.clashes.value.length" tone="warn" data-testid="mock-editor-clashes">
        这几项两边都改了，现在用的是你的：{{ editor.clashes.value.join("、") }}。看一眼再保存。
      </UiNotice>
      <UiNotice v-if="editor.issues.value.length" tone="danger" data-testid="mock-editor-issues">
        有 {{ editor.issues.value.length }} 处不对，改好再保存：
        <ul class="mke-issues">
          <li v-for="(issue, index) in editor.issues.value" :key="index"><b>{{ issue.where }}</b>：{{ issue.message }}</li>
        </ul>
      </UiNotice>
      <UiNotice v-if="editor.serverError.value" tone="danger" role="alert" data-testid="mock-editor-error">{{ editor.serverError.value }}</UiNotice>
      <UiNotice v-if="editor.savedNote.value" tone="ok" data-testid="mock-editor-saved">{{ editor.savedNote.value }}</UiNotice>
    </div>

    <UiSkeleton v-if="editor.loadingSet.value" kind="row" :count="4" label="正在读集" />
    <UiEmpty v-else-if="!editor.draft.value" icon="mock" :title="mock.error.value ? '读不到这个标签页的 Mock' : '这个站点还没有 Mock 集'" data-testid="mock-editor-empty">
      {{ mock.error.value || "新建一个集，从网络页的请求里加接口；或者在侧边栏的「Mock」页把这一页的接口存成一个场景、跟助手说要什么数据。" }}
      <template #actions>
        <UiButton size="sm" variant="primary" icon="plus" data-testid="mock-editor-create" @click="editor.createNew()">新建一个集</UiButton>
      </template>
    </UiEmpty>
    <template v-else>
      <UiTabs v-model="editor.tab.value" :tabs="tabs" aria-label="编辑什么" class="mke-tabs" @change="(tab) => (editor.tab.value = tab as MockEditorTab)" />
      <div class="mke-body">
        <MockInterfacesTab v-if="editor.tab.value === 'interfaces'" :editor="editor" :real-responses="realResponses" />
        <MockAxesTab v-else-if="editor.tab.value === 'axes'" :editor="editor" />
        <MockScenesTab v-else-if="editor.tab.value === 'scenes'" :editor="editor" />
        <MockHistoryTab v-else :editor="editor" />
      </div>
    </template>
  </section>
</template>
