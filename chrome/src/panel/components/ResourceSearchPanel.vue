<script setup lang="ts">
import { computed, ref } from "vue";
import { shouldHandleEnterKey } from "../../shared/keyboard";
import { buildResourceTree, type ResourceTreeFileRef, type ResourceTreeNode } from "../../shared/resources/resource-tree";
import UiBadge from "../../shared/ui/feedback/UiBadge.vue";
import UiButton from "../../shared/ui/controls/UiButton.vue";
import UiCheckbox from "../../shared/ui/controls/UiCheckbox.vue";
import UiCountDot from "../../shared/ui/feedback/UiCountDot.vue";
import UiInput from "../../shared/ui/controls/UiInput.vue";
import UiSelect from "../../shared/ui/controls/UiSelect.vue";
import type { ResourceSearchContext } from "../use-resource-search-context";

// 「资源搜索」页：这次只把原生的下拉和勾选框换成 shared/ui 的组件，布局沿用（设计说明第 9 节第 2 步）。
const scopeOptions = [
  { value: "all" as const, label: "全部" },
  { value: "generated" as const, label: "解析前" },
  { value: "source-mapped" as const, label: "解析后" }
];
const matchTypeOptions = [
  { value: "contains" as const, label: "包含" },
  { value: "exact" as const, label: "完全匹配" },
  { value: "regex" as const, label: "正则" }
];
const targetOptions = [
  { value: "both" as const, label: "两种都算" },
  { value: "generated-url" as const, label: "解析前的地址" },
  { value: "source-path" as const, label: "解析后的路径" }
];
const labelOf = (list: Array<{ value: string; label: string }>, value: string) => list.find((item) => item.value === value)?.label ?? value;

const { context } = defineProps<{
  context: ResourceSearchContext;
}>();

interface VisibleTreeRow {
  node: ResourceTreeNode;
  depth: number;
}

const expandedNodeIds = ref<Set<string>>(new Set());
const resourceTree = computed(() =>
  buildResourceTree({
    frames: context.frames.value,
    resources: context.resources.value,
    sourceMappedResources: context.sourceMappedResources.value,
    showSkippedResources: context.showSkippedResources.value,
    skipChromeExtensionResources: context.skipChromeExtensionResources.value,
    skipAnonymousScripts: context.skipAnonymousScripts.value
  })
);
const visibleTreeRows = computed(() => flattenTree(resourceTree.value.root.children, 0));

function flattenTree(nodes: ResourceTreeNode[], depth: number): VisibleTreeRow[] {
  return nodes.flatMap((node) => {
    const row = { node, depth };
    if (node.type === "file" || !expandedNodeIds.value.has(node.id)) {
      return [row];
    }
    return [row, ...flattenTree(node.children, depth + 1)];
  });
}

function statusText(file: ResourceTreeFileRef): string {
  if (file.ignored) {
    return "已忽略";
  }
  if (file.contentState === "skipped") {
    return "已跳过";
  }
  if (file.contentState === "failed") {
    return "失败";
  }
  if (file.contentState === "loaded") {
    return "已加载";
  }
  if (file.contentState === "missing") {
    return "缺少内容";
  }
  return "未加载";
}

function nodeIcon(node: ResourceTreeNode): string {
  if (node.type === "file") {
    if (node.file?.kind === "source-mapped") {
      return "◇";
    }
    return node.file?.resourceType === "stylesheet" ? "□" : "▱";
  }
  if (node.type === "folder") {
    return expandedNodeIds.value.has(node.id) ? "▾" : "▸";
  }
  return expandedNodeIds.value.has(node.id) ? "▾" : "▸";
}

function toggleTreeNode(node: ResourceTreeNode): void {
  if (node.type === "file") {
    return;
  }
  const next = new Set(expandedNodeIds.value);
  if (next.has(node.id)) {
    next.delete(node.id);
  } else {
    next.add(node.id);
  }
  expandedNodeIds.value = next;
}

function openTreeFile(file: ResourceTreeFileRef): void {
  if (file.kind === "generated") {
    const resource = context.resources.value.find((item) => item.id === file.id);
    if (resource) {
      context.openGeneratedResource(resource);
    }
    return;
  }
  const resource = context.sourceMappedResources.value.find((item) => item.id === file.id);
  if (resource) {
    context.openSourceMappedResource(resource);
  }
}

function ignoreTreeFile(file: ResourceTreeFileRef): void {
  if (file.kind === "generated") {
    const resource = context.resources.value.find((item) => item.id === file.id);
    if (resource) {
      void context.ignoreGeneratedResource(resource);
    }
    return;
  }
  const resource = context.sourceMappedResources.value.find((item) => item.id === file.id);
  if (resource) {
    void context.ignoreSourceMappedResource(resource);
  }
}

function handleSearchKeydown(event: KeyboardEvent): void {
  if (shouldHandleEnterKey(event)) {
    void context.searchResources();
  }
}
</script>

<template>
  <section class="pn-page resource-search-panel">
    <header class="pn-bar">
      <strong>资源搜索</strong>
      <span class="ui-muted pn-bar-note ui-ellipsis">搜这个标签页的脚本、样式等资源，也搜 Source Map 里的原始源码</span>
      <span class="ui-grow" />
      <UiButton size="sm" icon="refresh" :busy="context.isIndexing.value" @click="context.refreshResourceIndex()">
        {{ context.isIndexing.value ? "索引中" : "刷新索引" }}
      </UiButton>
      <UiButton size="sm" :aria-expanded="context.showIgnoreManager.value" @click="context.showIgnoreManager.value = !context.showIgnoreManager.value">
        忽略的资源
        <UiCountDot v-if="context.ignoredRuleCount.value" :count="context.ignoredRuleCount.value" label="条规则" />
      </UiButton>
    </header>

    <!-- 页头下面这一块沿用原来的布局（panel.css 第 3 块） -->
    <div class="resource-search-body">
    <section class="resource-search-toolbar">
      <span class="resource-search-input"><UiInput
        size="sm"
        icon="search"
        :model-value="context.query.value"
        placeholder="要搜的内容"
        aria-label="要搜的内容"
        @update:model-value="(value) => (context.query.value = value)"
        @keydown="handleSearchKeydown"
      /></span>
      <UiSelect size="sm" :model-value="context.scope.value" :options="scopeOptions" aria-label="搜索范围" @change="(value) => (context.scope.value = value as typeof context.scope.value)" />
      <UiCheckbox v-model="context.caseSensitive.value">区分大小写</UiCheckbox>
      <UiCheckbox v-model="context.regexEnabled.value">正则</UiCheckbox>
      <UiButton size="sm" variant="primary" @click="context.searchResources()">搜索</UiButton>
    </section>

    <section v-if="context.showIgnoreManager.value" class="resource-ignore-panel">
      <strong>忽略的资源</strong>
      <div class="resource-ignore-form">
        <span class="resource-ignore-input"><UiInput
          size="sm"
          :model-value="context.newIgnorePattern.value"
          placeholder="地址、路径或正则"
          aria-label="要忽略的资源"
          @update:model-value="(value) => (context.newIgnorePattern.value = value)"
          @enter="context.addIgnoreRule()"
        /></span>
        <UiSelect size="sm" :model-value="context.newIgnoreMatchType.value" :options="matchTypeOptions" aria-label="怎么比" @change="(value) => (context.newIgnoreMatchType.value = value as typeof context.newIgnoreMatchType.value)" />
        <UiSelect size="sm" :model-value="context.newIgnoreTarget.value" :options="targetOptions" aria-label="比哪个" @change="(value) => (context.newIgnoreTarget.value = value as typeof context.newIgnoreTarget.value)" />
        <UiButton size="sm" icon="plus" @click="context.addIgnoreRule()">加上</UiButton>
      </div>
      <p v-if="!context.ignoredRules.value.length" class="pn-help">还没有忽略的资源。</p>
      <div v-for="rule in context.ignoredRules.value" :key="rule.id" class="resource-ignore-rule">
        <UiCheckbox switch size="sm" :model-value="rule.enabled" :aria-label="`开着：${rule.pattern}`" @change="context.toggleIgnoreRule(rule.id)" />
        <span class="resource-ignore-pattern" :title="rule.pattern">{{ rule.pattern }}</span>
        <UiBadge size="sm">{{ labelOf(matchTypeOptions, rule.matchType) }}</UiBadge>
        <UiBadge size="sm">{{ labelOf(targetOptions, rule.target) }}</UiBadge>
        <UiButton size="xs" variant="ghost" icon="trash" label="删除" class="is-danger" @click="context.deleteIgnoreRule(rule.id)" />
      </div>
    </section>

    <main class="resource-search-layout">
      <section class="resource-tree-pane">
        <div class="mock-section-header">
          <strong>资源树</strong>
          <span class="mock-empty">可搜索 {{ resourceTree.searchableCount }} / 总计 {{ resourceTree.totalCount }}</span>
        </div>
        <div class="resource-toggles">
          <UiCheckbox v-model="context.skipChromeExtensionResources.value" size="sm">跳过扩展自己的资源（chrome-extension://）</UiCheckbox>
          <UiCheckbox v-model="context.showSkippedResources.value" size="sm">显示跳过的二进制资源</UiCheckbox>
          <UiCheckbox v-model="context.skipAnonymousScripts.value" size="sm">跳过匿名脚本</UiCheckbox>
        </div>
        <div v-if="!visibleTreeRows.length" class="mock-empty">暂无资源索引。</div>
        <div v-else class="resource-tree">
          <div
            v-for="{ node, depth } in visibleTreeRows"
            :key="node.id"
            class="resource-tree-row"
            :class="{ 'is-file': node.type === 'file', 'is-ignored': node.file?.ignored }"
          >
            <button
              v-if="node.type !== 'file'"
              class="resource-tree-node"
              type="button"
              :title="node.title"
              :style="{ paddingLeft: `${4 + depth * 14}px` }"
              @click="toggleTreeNode(node)"
            >
              <span class="resource-tree-icon">{{ nodeIcon(node) }}</span>
              <span class="resource-tree-label">{{ node.label }}</span>
            </button>
            <button
              v-else-if="node.file"
              class="resource-tree-node resource-tree-file"
              type="button"
              :title="node.title"
              :style="{ paddingLeft: `${4 + depth * 14}px` }"
              @click="openTreeFile(node.file)"
            >
              <span class="resource-tree-icon">{{ nodeIcon(node) }}</span>
              <span class="resource-tree-label">{{ node.label }}</span>
              <span class="resource-tree-status">{{ statusText(node.file) }}</span>
            </button>
            <UiButton v-if="node.file" size="xs" variant="ghost" class="resource-tree-ignore" @click="ignoreTreeFile(node.file)">忽略</UiButton>
          </div>
        </div>
      </section>

      <section class="resource-result-pane">
        <div class="mock-section-header">
          <strong>搜索结果</strong>
          <span class="mock-empty">{{ context.results.value.length }} 条</span>
        </div>
        <div v-if="context.message.value" class="resource-search-message">{{ context.message.value }}</div>
        <article v-if="context.sourcePreview.value" class="resource-source-preview">
          <div class="mock-section-header">
            <div>
              <strong>{{ context.sourcePreview.value.title }}</strong>
              <span class="mock-empty">命中行 {{ context.sourcePreview.value.lineNumber }}</span>
            </div>
            <UiButton size="xs" @click="context.closeSourcePreview()">关闭预览</UiButton>
          </div>
          <div class="mock-empty">{{ context.sourcePreview.value.url || "无真实 URL，来自 Debugger 脚本源码" }}</div>
          <div v-for="item in context.sourcePreview.value.meta" :key="item" class="mock-empty">{{ item }}</div>
          <pre class="code resource-source-preview-code">{{ context.sourcePreview.value.excerpt }}</pre>
        </article>
        <div v-if="!context.results.value.length" class="mock-empty">暂无搜索结果。</div>
        <article v-for="result in context.results.value" :key="result.id" class="resource-result-card">
          <div class="resource-result-title">
            <button class="link-button" type="button" @click="context.openResourceResult(result)">
              {{ result.title }}
            </button>
            <UiBadge size="sm">{{ result.scope === "generated" ? "解析前" : "解析后" }}</UiBadge>
          </div>
          <div class="mock-empty">{{ result.url }}:{{ result.lineNumber }}:{{ result.columnNumber }}</div>
          <pre class="code resource-result-snippet">{{ result.snippet }}</pre>
          <UiButton size="xs" variant="ghost" @click="context.ignoreSearchResult(result)">忽略这个资源</UiButton>
        </article>

        <div class="mock-empty">Source Map 源文件已归入左侧资源树，可直接点击定位或忽略。</div>
      </section>
    </main>
    </div>
  </section>
</template>
