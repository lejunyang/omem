<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { MOCK_CHANGED, mockLibrary, type MockLibraryCommands } from "../shared/mock/mock-messages";
import { mockContentSchema } from "../shared/mock/mock-set";
import type { MockSetSummary } from "../shared/mock/mock-sync-types";
import { exportFileName, issueTarget, snapshotFromImport } from "../shared/mock/panel/mock-view";
import { confirmDialog } from "../shared/ui/dialog";
import UiBadge from "../shared/ui/feedback/UiBadge.vue";
import UiButton from "../shared/ui/controls/UiButton.vue";
import UiIcon from "../shared/ui/icons/UiIcon.vue";
import UiNotice from "../shared/ui/feedback/UiNotice.vue";
import UiSelect from "../shared/ui/controls/UiSelect.vue";
import UiSkeleton from "../shared/ui/feedback/UiSkeleton.vue";
import type { OmemContext } from "../sidepanel/use-omem";

// 管理页「Mock 集」（稿子 admin-mocks）：本人能读到的全部集（omem 上的，和只在这台浏览器的本地集）。
// 本地集能“存到 omem”（选空间）；每个集能导出成 JSON、删除；导入 JSON 先按同一份 schema 校验，通过了建成本地集。
// 后台在 background/mock/mock-library-service.ts（omem-mock:library），不跟着哪个标签页；编辑内容在 DevTools 的 omem 面板。

const props = defineProps<{ omem: OmemContext }>();
const rows = ref<MockSetSummary[]>([]);
const offline = ref(false);
const server = ref<string | null>(null);
const loading = ref(true);
const error = ref("");
const done = ref("");
const busy = ref("");
const publishTo = ref<Record<string, string>>({});
const fileInput = ref<HTMLInputElement>();

async function call<K extends keyof MockLibraryCommands>(op: K, args: MockLibraryCommands[K]["args"]): Promise<MockLibraryCommands[K]["value"]> {
  const reply = await mockLibrary(op, args).catch((failure: Error) => ({ ok: false as const, error: failure.message }));
  if (!reply) throw new Error("扩展的后台没有响应");
  if (!reply.ok) throw new Error(reply.error);
  return reply.value;
}

async function load(): Promise<void> {
  loading.value = true;
  try {
    const list = await call("list", {});
    rows.value = list.sets;
    offline.value = list.offline;
    server.value = list.server;
    error.value = "";
  } catch (failure) {
    error.value = (failure as Error).message;
  } finally {
    loading.value = false;
  }
}
// 别处（侧边栏、DevTools）存了集，后台会让标签页重读并发 omem-mock:changed：这里顺手也重读
let timer = 0;
const onMessage = (message: { type?: string }) => {
  if (message?.type !== MOCK_CHANGED) return;
  clearTimeout(timer);
  timer = window.setTimeout(() => void load(), 300);
};
onMounted(() => {
  void load();
  chrome.runtime.onMessage.addListener(onMessage);
});
onBeforeUnmount(() => chrome.runtime.onMessage.removeListener(onMessage));
watch(() => props.omem.activeId.value, () => void load());

const spaceOptions = computed(() => props.omem.spaces.value.map((space) => ({ value: space.id, label: space.name })));
function meta(set: MockSetSummary): string {
  const sites = set.sites.map((site) => site.host + (site.pathPrefix && site.pathPrefix !== "/" ? site.pathPrefix : "")).join("、");
  return [set.space === null ? "只在这台浏览器" : `空间 ${spaceName(set.space)}`, sites, `v${set.revision}`, set.scenes.length ? `${set.scenes.length} 个场景` : ""].filter(Boolean).join(" · ");
}
function spaceName(id: string): string {
  return props.omem.spaces.value.find((space) => space.id === id)?.name ?? id;
}

async function act(id: string, work: () => Promise<string>): Promise<void> {
  busy.value = id;
  error.value = "";
  done.value = "";
  try {
    done.value = await work();
    await load();
  } catch (failure) {
    error.value = (failure as Error).message;
  } finally {
    busy.value = "";
  }
}

function publish(set: MockSetSummary): Promise<void> {
  const space = publishTo.value[set.id] ?? spaceOptions.value[0]?.value;
  return act(set.id, async () => {
    if (!space) throw new Error("这个连接没有能写的空间");
    await call("publish", { id: set.id, space });
    return `「${set.name}」存到了 ${spaceName(space)}。本地那一份还在，确认没问题可以删掉。`;
  });
}

async function remove(set: MockSetSummary): Promise<void> {
  const ok = await confirmDialog(`删除「${set.name}」？`, {
    message: set.space === null ? "只在这台浏览器里的集，删了就没有了（可以先导出一份）。" : `从 omem 的空间 ${spaceName(set.space)} 里删掉，别人也看不到了；历史版本由 omem 留着。`,
    okText: "删除",
    danger: true
  });
  if (!ok) return;
  await act(set.id, async () => {
    await call("delete", { id: set.id, baseRevision: set.revision });
    return `删掉了「${set.name}」`;
  });
}

/** 导出：完整内容（名字、站点、仓库、content），能原样导入 */
function exportSet(set: MockSetSummary): Promise<void> {
  return act(set.id, async () => {
    const full = await call("get", { id: set.id });
    const data = { name: full.name, sites: full.sites, repo: full.repo, content: full.content };
    const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = exportFileName(full.name);
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return `导出了「${full.name}」`;
  });
}

/** 导入：读文件 → 校验 → 建成本地集（之后可以存到 omem） */
async function importFile(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  if (!file) return;
  await act("import", async () => {
    let raw: unknown;
    try {
      raw = JSON.parse(await file.text());
    } catch {
      throw new Error(`${file.name} 不是 JSON 文件`);
    }
    const data = snapshotFromImport(raw);
    const checked = mockContentSchema.safeParse(data.content);
    if (!checked.success) {
      const issue = checked.error.issues[0];
      throw new Error(`${file.name} 的内容不对：${issueTarget(data.content, issue.path)}：${issue.message}${checked.error.issues.length > 1 ? `（还有 ${checked.error.issues.length - 1} 处）` : ""}`);
    }
    await call("create", { space: null, data });
    return `导入了「${data.name}」，先放在这台浏览器；要给别人用就“存到 omem”。`;
  });
}
</script>

<template>
  <section class="adm-card" aria-labelledby="adm-mocks-title" data-testid="admin-mocks">
    <div class="adm-card-head">
      <h2 id="adm-mocks-title">Mock 集</h2>
      <span class="ui-grow" />
      <input ref="fileInput" type="file" accept="application/json,.json" hidden data-testid="admin-mock-file" @change="importFile" />
      <UiButton size="sm" icon="download" :busy="busy === 'import'" data-testid="admin-mock-import" @click="fileInput?.click()">导入 JSON</UiButton>
    </div>
    <p class="adm-lead">一个集属于一个空间，写明用在哪些站点。存在 omem 里的集换台电脑、换个人连上同一个 omem 也能用；只在这台浏览器的本地集可以存到 omem。接口和变体在 DevTools 的 omem 面板里改。</p>
    <UiNotice v-if="!server" tone="warn">没连 omem：只列出这台浏览器里的本地集。</UiNotice>
    <UiNotice v-else-if="offline" tone="warn">连不上 omem：omem 上的集是上次读到的缓存。</UiNotice>
    <UiNotice v-if="error" tone="danger" role="alert" data-testid="admin-mock-error">{{ error }}</UiNotice>
    <UiNotice v-if="done" tone="ok" data-testid="admin-mock-done">{{ done }}</UiNotice>
    <UiSkeleton v-if="loading && !rows.length" kind="row" :count="3" label="正在读 Mock 集" />
    <p v-else-if="!rows.length" class="adm-none">还没有 Mock 集。在侧边栏的「Mock」页把一页的接口存成场景，或者在这里导入一份 JSON。</p>
    <ul v-else class="adm-mock-list">
      <li v-for="set in rows" :key="set.id" :data-testid="`admin-mock-${set.id}`">
        <UiIcon name="mock" size="sm" />
        <div class="adm-mock-main">
          <b>{{ set.name }}</b>
          <small :title="meta(set)">{{ meta(set) }}</small>
        </div>
        <div class="adm-mock-acts">
          <UiBadge :tone="set.space === null ? 'default' : 'ok'" size="sm">{{ set.space === null ? "本机" : "omem" }}</UiBadge>
          <template v-if="set.space === null && server && spaceOptions.length">
            <UiSelect
              class="adm-mock-space"
              size="sm"
              :model-value="publishTo[set.id] ?? spaceOptions[0].value"
              :options="spaceOptions"
              aria-label="存到哪个空间"
              @change="(id) => (publishTo[set.id] = String(id))"
            />
            <UiButton size="sm" :busy="busy === set.id" data-testid="admin-mock-publish" @click="publish(set)">存到 omem</UiButton>
          </template>
          <UiButton size="sm" variant="ghost" icon="download" label="导出 JSON" data-testid="admin-mock-export" @click="exportSet(set)" />
          <UiButton size="sm" variant="ghost" icon="trash" label="删除" data-testid="admin-mock-delete" @click="remove(set)" />
        </div>
      </li>
    </ul>
  </section>
</template>
