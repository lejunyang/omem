<script setup lang="ts">
import { computed } from "vue";
import { phaseLabel, progressSegments, stepCounter, stepRows, taskSource, taskTitle, type BridgeTaskView } from "../../shared/bridge/bridge-view";
import UiButton from "../../shared/ui/controls/UiButton.vue";
import UiIcon from "../../shared/ui/icons/UiIcon.vue";

/**
 * 「操作」页的一张任务卡（设计稿 side-act 的任务卡）：正在做的那一步做标题、哪次运行、临场操作还是照技能回放、
 * 在哪个标签页；进度条（一步一段：做完绿、正在做蓝、等你暖色、失败红）和步骤列表；暂停 / 继续、停下、看这个标签页。
 * 停在登录框的任务不在这里给“继续”，由「等你处理」那张暖色卡给（ActPanel）。
 */
const props = defineProps<{ task: BridgeTaskView; tabTitle?: string; busy?: boolean; webUrl?: string | null }>();
const emit = defineEmits<{ control: [action: "pause" | "resume" | "stop"]; show: [] }>();

const rows = computed(() => stepRows(props.task));
const segments = computed(() => progressSegments(props.task));
const counter = computed(() => stepCounter(props.task));
const title = computed(() => taskTitle(props.task));
const paused = computed(() => props.task.phase === "paused");
const meta = computed(() => {
  const parts = [taskSource(props.task)];
  if (counter.value) parts.push(`第 ${counter.value.current} / ${counter.value.total} 步`);
  parts.push(phaseLabel(props.task));
  return parts.join(" · ");
});
const candidates = computed(() => (props.task.candidates ?? []).slice(0, 5).map((c) => {
  const l = c.locator ?? c;
  return c.description || [l.role, l.name || l.text].filter(Boolean).join(" ") || l.css || "";
}).filter(Boolean));
</script>

<template>
  <article class="act-task" :class="`is-${props.task.phase}`" data-testid="act-task" :data-phase="props.task.phase" :data-task="props.task.taskId">
    <header class="act-task-head">
      <span class="act-task-dot" aria-hidden="true" />
      <div class="act-task-titles">
        <strong class="ui-clamp2" :title="title" data-testid="act-task-title">{{ title }}</strong>
        <small class="ui-ellipsis" data-testid="act-task-meta" :title="meta">{{ meta }}</small>
        <small class="ui-ellipsis act-task-where" :title="`运行 ${props.task.runId}`">
          运行 <a v-if="props.webUrl" :href="props.webUrl" target="_blank" rel="noreferrer">{{ props.task.runId.slice(0, 12) }}</a><template v-else>{{ props.task.runId.slice(0, 12) }}</template>
          <template v-if="props.tabTitle"> · {{ props.tabTitle }}</template>
        </small>
      </div>
    </header>
    <div v-if="segments.length" class="act-progress" role="progressbar" :aria-valuemin="0" :aria-valuemax="segments.length" :aria-valuenow="rows.filter((r) => r.state === 'done').length" aria-label="做到第几步">
      <i v-for="(segment, i) in segments" :key="i" :class="`is-${segment}`" />
    </div>
    <ol v-if="rows.length" class="act-steps" data-testid="act-steps">
      <li v-for="row in rows" :key="row.id" :class="`is-${row.state}`" :data-state="row.state">
        <span class="act-step-mark" aria-hidden="true">
          <UiIcon v-if="row.state === 'done'" name="check" size="xs" />
          <UiIcon v-else-if="row.state === 'failed'" name="x" size="xs" />
          <template v-else>{{ row.number }}</template>
        </span>
        <span class="act-step-text">{{ row.text }}<template v-if="row.note"><b> · {{ row.note }}</b></template></span>
      </li>
    </ol>
    <p v-else-if="props.task.message" class="act-task-msg">{{ props.task.message }}</p>
    <ul v-if="candidates.length" class="act-candidates" aria-label="对上的候选">
      <li v-for="(candidate, i) in candidates" :key="i" class="ui-ellipsis" :title="candidate">{{ candidate }}</li>
    </ul>
    <footer class="act-task-acts">
      <UiButton v-if="!paused" size="sm" icon="pause" :busy="props.busy" :disabled="props.task.phase === 'login' || props.task.phase === 'site'" data-testid="act-pause" @click="emit('control', 'pause')">暂停</UiButton>
      <UiButton v-else size="sm" icon="play" :busy="props.busy" data-testid="act-resume" @click="emit('control', 'resume')">继续</UiButton>
      <UiButton size="sm" variant="danger" icon="stop" :disabled="props.busy" data-testid="act-stop" @click="emit('control', 'stop')">停下</UiButton>
      <span class="ui-grow" />
      <UiButton v-if="props.task.tabId !== undefined" size="sm" variant="ghost" data-testid="act-show-tab" @click="emit('show')">看这个标签页</UiButton>
    </footer>
  </article>
</template>

<style>
.act-task {
  display: grid;
  gap: 9px;
  min-width: 0;
  padding: 11px 12px;
  border: 1px solid var(--line);
  border-radius: var(--radius);
  background: var(--panel);
}
.act-task-head {
  display: flex;
  gap: 8px;
  align-items: flex-start;
  min-width: 0;
}
.act-task-dot {
  flex: none;
  width: 8px;
  height: 8px;
  margin-top: 6px;
  border-radius: 50%;
  background: var(--accent);
}
.act-task.is-pending .act-task-dot,
.act-task.is-login .act-task-dot,
.act-task.is-site .act-task-dot {
  background: var(--warn);
}
.act-task.is-paused .act-task-dot,
.act-task.is-queued .act-task-dot {
  background: var(--muted);
}
.act-task-titles {
  display: grid;
  gap: 1px;
  min-width: 0;
}
.act-task-titles strong {
  font-size: 13.5px;
}
.act-task-titles small {
  color: var(--muted);
  font-size: 12px;
}
.act-progress {
  display: grid;
  grid-auto-columns: minmax(0, 1fr);
  grid-auto-flow: column;
  gap: 3px;
}
.act-progress i {
  height: 4px;
  border-radius: 2px;
  background: var(--line);
}
.act-progress i.is-done {
  background: var(--ok);
}
.act-progress i.is-current {
  background: var(--accent);
}
.act-progress i.is-waiting {
  background: var(--warn);
}
.act-progress i.is-failed {
  background: var(--danger);
}
.act-steps {
  display: grid;
  gap: 5px;
  margin: 0;
  padding: 0;
  list-style: none;
}
.act-steps li {
  display: flex;
  gap: 7px;
  align-items: flex-start;
  min-width: 0;
  color: var(--ink-2);
  font-size: 12.5px;
}
.act-steps li.is-todo {
  color: var(--muted);
}
.act-steps li.is-current,
.act-steps li.is-waiting,
.act-steps li.is-failed {
  color: var(--ink);
  font-weight: 600;
}
.act-step-mark {
  display: grid;
  flex: none;
  place-items: center;
  width: 18px;
  height: 18px;
  color: var(--muted);
  font-size: 11px;
  font-weight: 600;
  border-radius: 50%;
  background: var(--sunken);
}
.is-done > .act-step-mark {
  color: var(--ok);
  background: var(--ok-soft);
}
.is-current > .act-step-mark {
  color: var(--accent-ink);
  background: var(--accent);
}
.is-waiting > .act-step-mark {
  color: var(--panel);
  background: var(--warn);
}
.is-failed > .act-step-mark {
  color: var(--panel);
  background: var(--danger);
}
.act-step-text {
  min-width: 0;
  padding-top: 1px;
  overflow-wrap: anywhere;
}
.act-step-text b {
  font-weight: 600;
}
.is-failed .act-step-text b {
  color: var(--danger);
}
.act-task-msg {
  color: var(--ink-2);
  font-size: 12.5px;
}
.act-candidates {
  display: grid;
  gap: 2px;
  margin: 0;
  padding: 6px 8px;
  color: var(--ink-2);
  font-family: var(--mono);
  font-size: 11.5px;
  list-style: none;
  border-radius: 6px;
  background: var(--sunken);
}
.act-task-acts {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
}
</style>
