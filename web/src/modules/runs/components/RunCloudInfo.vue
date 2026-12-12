<script setup lang="ts">
import { computed } from "vue";
import { EXCHANGE_STATUS, artifactHref, artifactType, importText, type CloudArtifact, type CloudExecution, type GitExchange } from "../lib/run-cloud";
import MonoLine from "../../../ui/MonoLine.vue";

/**
 * A run that went to the cloud (lib/run-cloud.ts): it ran in Doubao's cloud and its commands were not
 * approved by omem; the Git exchange repository and what was imported (kept aside with the reason and
 * the branch when it could not fast-forward); and the documents and files the cloud made.
 */
const props = defineProps<{ output: Record<string, unknown>; artifacts?: CloudArtifact[] }>();
const exec = computed(() => props.output.cloudExecution as CloudExecution | undefined);
const git = computed(() => props.output.gitExchange as GitExchange | undefined);
const imported = computed(() => importText(git.value?.import));
const list = computed(() => props.artifacts ?? []);
</script>

<template>
  <section v-if="exec || git || list.length" class="card pad rc" aria-label="云端执行">
    <p v-if="exec" class="rc-notice small" role="note">{{ exec.notice || "在豆包云端执行，命令未经 omem 审批" }}</p>
    <dl v-if="git" class="rc-facts small">
      <dt>交换仓库</dt>
      <dd>
        <span class="badge" :class="{ warn: git.status === 'retained' || git.status === 'held' }">{{ EXCHANGE_STATUS[git.status ?? ""] ?? git.status ?? "—" }}</span>
        <span v-if="git.branch" class="rc-mono"><MonoLine :text="git.branch" copy /></span>
      </dd>
      <template v-if="imported">
        <dt>导回</dt>
        <dd>
          <span :class="`t-${imported.tone}`">{{ imported.text }}</span>
          <span v-if="git.import?.head && git.import.status === 'imported'" class="muted mono">→ {{ git.import.head.slice(0, 8) }}</span>
        </dd>
      </template>
      <template v-if="git.import?.status === 'retained'">
        <dt v-if="git.import.reason">原因</dt>
        <dd v-if="git.import.reason">{{ git.import.reason }}</dd>
        <dt>提交在</dt>
        <dd>
          <span v-if="git.import.ref" class="rc-mono"><MonoLine :text="git.import.ref" copy /></span>
          <span v-else class="muted">交换仓库（已保留）</span>
        </dd>
      </template>
    </dl>
    <div v-if="list.length" class="rc-arts">
      <span class="small muted">云端做出的产物（{{ list.length }}）</span>
      <ul>
        <li v-for="(a, i) in list" :key="a.id ?? i" class="small">
          <span class="badge">{{ artifactType(a.type) }}</span>
          <a v-if="artifactHref(a)" :href="artifactHref(a)!" target="_blank" rel="noopener noreferrer" class="rc-name" :title="a.url">{{ a.name || a.url }}</a>
          <span v-else class="rc-name" :title="a.url">{{ a.name || a.url || a.artifactId }}</span>
        </li>
      </ul>
    </div>
  </section>
</template>

<style scoped>
.rc {
  display: grid;
  gap: 10px;
  min-width: 0;
}
.rc-notice {
  margin: 0;
  padding: 6px 10px;
  border-radius: var(--radius-sm);
  background: var(--warn-soft);
  color: var(--warn);
}
.rc-facts {
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr);
  gap: 4px 12px;
  margin: 0;
  align-items: center;
}
.rc-facts dt {
  color: var(--muted);
}
.rc-facts dd {
  margin: 0;
  min-width: 0;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.rc-mono {
  display: block;
  min-width: 0;
  max-width: 100%;
  flex: 1 1 160px;
}
.rc-arts ul {
  list-style: none;
  margin: 4px 0 0;
  padding: 0;
  display: grid;
  gap: 4px;
}
.rc-arts li {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.rc-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}
.t-ok {
  color: var(--ok);
}
.t-warn {
  color: var(--warn);
}
.t-muted {
  color: var(--muted);
}
</style>
