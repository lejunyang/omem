<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { demoAbout, demoCountsText, demoElapsed, organizeChoices } from "../shared/demo";
import type { RecordingTarget } from "../shared/omem-client";
import UiButton from "../shared/ui/controls/UiButton.vue";
import UiIcon from "../shared/ui/icons/UiIcon.vue";
import UiNotice from "../shared/ui/feedback/UiNotice.vue";
import UiSelect from "../shared/ui/controls/UiSelect.vue";
import UiTextarea from "../shared/ui/controls/UiTextarea.vue";
import type { DemoContext } from "./use-demo";
import type { OmemContext } from "./use-omem";
import { useConversation } from "./conversation/use-conversation";

// 侧边栏的「演示」横幅（设计说明 3.1 第 2 条）：演示中是一条蓝底横幅（计时、记下了什么、结束），
// 「选择」页和录制的发送都改成记进这次演示。没在演示时，连接行上的「演示」按钮（壳里）打开这里的表单。
// 只有 omem 的本人能演示（服务端也只认本人），别的账号不显示。

const props = defineProps<{ omem: OmemContext; demo: DemoContext }>();
const opening = defineModel<boolean>("opening", { default: false });
const { current, ended, busy, error, now } = props.demo;
const chat = useConversation();
watch(ended, value => {
  if (value && value.organize !== "none") chat.open(value);
});

const isOwner = computed(() => props.omem.status.value.state === "ok" && props.omem.status.value.me.id === "owner");
const goal = ref("");
const target = ref("");
const targets = ref<RecordingTarget[]>([]);
const stopping = ref(false);

// 打开表单时读一次可以连着的关注和事项（读不到就只能不连）。
watch(opening, async (open) => {
  if (open && !targets.value.length) targets.value = await props.omem.recordingTargets().catch(() => []);
});
// 别处结束了演示：收起“结束”的选项。
watch(current, (demo) => {
  if (!demo) stopping.value = false;
  else opening.value = false;
});

const targetOptions = computed(() => [
  { value: "", label: "不连着关注或事项" },
  ...targets.value.map((t) => ({ value: `${t.kind}:${t.id}`, label: t.name, group: t.kind === "context" ? "关注" : "事项" }))
]);
const about = computed(() => (current.value ? demoAbout(current.value) : ""));
const choices = computed(() => (current.value ? organizeChoices(current.value) : []));
const link = computed(() => (current.value ? props.omem.webUrl(`/ask/${current.value.conversationId}`) : null));

async function start(): Promise<void> {
  if (!goal.value.trim()) return;
  if (await props.demo.start(goal.value, target.value)) {
    opening.value = false;
    goal.value = "";
    target.value = "";
  }
}

async function stop(organize: "skill" | "lessons" | "none"): Promise<void> {
  if (await props.demo.stop(organize)) stopping.value = false;
}
</script>

<template>
  <section v-if="isOwner && (current || opening || ended || error)" class="demo-bar" :class="{ 'is-live': current }" aria-label="演示" data-testid="demo-bar">
    <!-- 演示中：一行横幅，下面一行小字是记下了什么 -->
    <template v-if="current">
      <div class="demo-live" title="在页面上选的内容和录制都记进这次演示；你在飞书里发的消息结束时一起收。">
        <UiIcon name="film" size="sm" />
        <strong>演示中</strong>
        <span class="demo-goal" :title="current.goal">{{ current.goal }}</span>
        <span class="demo-time" data-testid="demo-elapsed">{{ demoElapsed(current.startedAt, now) }}</span>
        <UiButton v-if="!stopping" size="xs" data-testid="demo-stop" @click="stopping = true">结束</UiButton>
      </div>
      <div class="demo-sub">
        <span class="demo-sub-text"><template v-if="about">{{ about }} · </template><span data-testid="demo-counts">{{ demoCountsText(current) }}</span></span>
        <a v-if="link" :href="link" target="_blank" rel="noreferrer">对话</a>
      </div>
      <div v-if="stopping" class="demo-actions">
        <UiButton
          v-for="(choice, index) in choices"
          :key="choice.value"
          size="sm"
          :variant="index === 0 ? 'primary' : choice.value === 'none' ? 'ghost' : 'default'"
          :title="choice.title"
          :disabled="busy"
          :data-testid="`demo-stop-${choice.value}`"
          @click="stop(choice.value)"
        >
          {{ choice.label }}
        </UiButton>
        <span class="ui-grow" />
        <UiButton size="sm" variant="ghost" :disabled="busy" @click="stopping = false">接着演示</UiButton>
      </div>
    </template>

    <!-- 没在演示：开始的表单 -->
    <form v-else-if="opening" class="demo-form" @submit.prevent="start">
      <label class="ui-field">
        <span class="ui-field-label">要教助手什么</span>
        <UiTextarea v-model="goal" :rows="2" enter-submits placeholder="例如：值班群里有人报退款失败时怎么查" data-testid="demo-goal" @submit="start" />
      </label>
      <UiSelect v-if="targets.length" v-model="target" size="sm" :options="targetOptions" aria-label="连着哪件事" title="整理成经验时存进哪个关注或事项" />
      <p class="ui-hint">开始后在页面上做一遍、指给助手看（选元素、截图、录制），需要时在飞书里照常回人。结束时助手把这一段整理成技能或经验，先跟你确认。</p>
      <div class="demo-actions">
        <span class="ui-grow" />
        <UiButton size="sm" variant="ghost" @click="opening = false">取消</UiButton>
        <UiButton size="sm" variant="primary" type="submit" :disabled="busy || !goal.trim()" data-testid="demo-start">开始演示</UiButton>
      </div>
    </form>

    <div v-else-if="ended" class="demo-ended" data-testid="demo-ended">
      <span class="demo-ended-text">「{{ ended.goal }}」已结束{{ ended.organize === "none" ? "" : "，助手在整理" }}</span>
      <button type="button" class="ui-link" @click="chat.open(ended)">查看对话</button>
      <a v-if="ended.link" :href="ended.link" target="_blank" rel="noreferrer">去看</a>
    </div>
    <UiNotice v-if="error" tone="danger" class="demo-error">{{ error }}</UiNotice>
  </section>
</template>

<style>
.demo-bar {
  display: grid;
  gap: 6px;
  min-width: 0;
  padding: 6px 10px;
  font-size: 12.5px;
  border-bottom: 1px solid var(--line);
  background: var(--panel);
}
.demo-bar.is-live {
  background: var(--accent-soft);
}
.demo-live {
  display: flex;
  gap: 6px;
  align-items: center;
  min-width: 0;
}
.demo-live > .ui-icon {
  color: var(--accent);
}
.demo-live strong {
  flex: none;
}
.demo-goal {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.demo-goal::before {
  content: "· ";
  color: var(--muted);
}
.demo-time {
  flex: none;
  color: var(--ink-2);
  font-family: var(--mono);
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
}
.demo-sub {
  display: flex;
  gap: 8px;
  align-items: center;
  min-width: 0;
  padding-left: 20px;
  color: var(--muted);
  font-size: 11.5px;
}
.demo-sub-text {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.demo-sub a {
  flex: none;
}
.demo-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
  min-width: 0;
}
.demo-form {
  display: grid;
  gap: 8px;
  padding: 4px 0;
}
.demo-ended {
  display: flex;
  gap: 8px;
  align-items: center;
  min-width: 0;
  color: var(--muted);
}
.demo-ended-text {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
