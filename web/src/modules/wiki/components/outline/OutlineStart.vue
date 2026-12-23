<script setup lang="ts">
import { computed, ref } from "vue";
import { get, post } from "../../../../api";
import { toast } from "../../../../store";
import Skeleton from "../../../../ui/Skeleton.vue";
import type { OutlineSet } from "../../lib/outline";

/**
 * 还没有收录提纲时怎么开始：让助理起草（已经有页面的，照现有的页面和目录整理），从现成的一套开始，或者自己加栏目。
 * `pages`：这个空间现有多少页。
 */
const props = defineProps<{ space: string; pages: number; manage: boolean }>();
const emit = defineEmits<{ changed: []; add: [] }>();
const focus = ref("");
const busy = ref<"draft" | "set" | "">("");
const decider = computed(() => (props.manage ? "你" : "能管理这个空间的人"));

async function start(what: "draft" | "set", path: string, body: object, done: string) {
  busy.value = what;
  try {
    await post(`/api/wiki/${encodeURIComponent(props.space)}/sections/${path}`, body);
    toast(done, "ok");
    emit("changed");
  } catch (e) {
    toast((e as Error).message, "error");
  } finally {
    busy.value = "";
  }
}
const draft = () => start("draft", "derive", { focus: focus.value.trim() || undefined }, `助理开始读材料了，提纲写好后等${decider.value}定`);

const sets = ref<OutlineSet[] | null>(null);
const error = ref("");
async function load() {
  error.value = "";
  try { sets.value = await get<OutlineSet[]>("/api/wiki/outlines"); }
  catch (e) { error.value = (e as Error).message; }
}
void load();
const name = ref("");
const set = computed(() => sets.value?.find((s) => s.name === name.value) ?? null);
const useSet = () => start("set", "template", { name: name.value }, "收录提纲建好了，随时能改");
</script>

<template>
  <div class="start">
    <section>
      <h4>{{ pages ? "让助理按现有页面整理" : "让助理起草" }}</h4>
      <p v-if="pages" class="small">助理看一遍现有的 {{ pages }} 页和目录，整理成一份提纲给{{ decider }}定。旧页不动，以后写的新页都要归到一个栏目。</p>
      <p v-else class="small">助理读完这个空间的材料，交一份提纲给{{ decider }}定。采纳后每个栏目先写一页样张，看过再写其余的。</p>
      <textarea v-model="focus" class="textarea" rows="2" maxlength="2000" aria-label="写给谁看、重点是什么" placeholder="写给谁看、重点是什么（可以不写）。例如：给新来的客服看，重点是退款和优惠券" />
      <button type="button" class="btn sm primary" :disabled="!!busy" @click="draft">{{ busy === "draft" ? "正在安排…" : pages ? "开始整理" : "开始起草" }}</button>
    </section>
    <section>
      <h4>从现成的一套开始</h4>
      <p class="small">选一套，里面的栏目直接放进这个空间，之后随便改。{{ pages ? "旧页不动，以后写的新页都要归到一个栏目。" : "开始写的时候也是每个栏目先写一页样张。" }}</p>
      <Skeleton v-if="!sets && !error" variant="lines" :rows="2" />
      <p v-else-if="error" class="small">{{ error }} <button type="button" class="btn ghost sm" @click="load">重试</button></p>
      <template v-else>
        <div class="sets" role="group" aria-label="选一套">
          <button v-for="s in sets" :key="s.name" type="button" class="set" :aria-pressed="name === s.name" @click="name = name === s.name ? '' : s.name">{{ s.name }}</button>
        </div>
        <template v-if="set">
          <ul class="inside small">
            <li v-for="s in set.sections" :key="s.id"><strong>{{ s.name }}</strong><span>{{ s.answers }}</span></li>
          </ul>
          <button type="button" class="btn sm primary" :disabled="!!busy" @click="useSet">{{ busy === "set" ? "正在放进来…" : `用“${set.name}”这一套` }}</button>
        </template>
      </template>
    </section>
    <p class="small own">都不合适的话，<button type="button" class="link" @click="emit('add')">自己加一个栏目</button>。</p>
  </div>
</template>

<style scoped>
.start {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 12px;
  text-align: left;
}
section {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 10px;
  padding: 16px 18px;
  border: 1px solid var(--line);
  border-radius: var(--radius);
  background: var(--panel);
}
h4 {
  margin: 0;
  font-size: 15px;
  font-weight: 650;
  color: var(--ink);
}
.start p {
  margin: 0;
  max-width: none;
  color: var(--ink-2);
}
section > .btn {
  justify-self: start;
}
.sets {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.set {
  padding: 4px 12px;
  border: 1px solid var(--line-strong);
  border-radius: 999px;
  background: var(--panel);
  color: var(--ink-2);
  font: inherit;
  font-size: 13px;
  overflow-wrap: anywhere;
  cursor: pointer;
}
.set:hover {
  background: var(--hover);
}
.set[aria-pressed="true"] {
  border-color: var(--accent);
  background: var(--accent-soft);
  color: var(--accent);
  font-weight: 600;
}
.inside {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 6px;
  margin: 0;
  padding: 0;
  list-style: none;
}
.inside li {
  display: grid;
  grid-template-columns: 7em minmax(0, 1fr);
  gap: 12px;
  color: var(--ink-2);
}
.inside strong {
  color: var(--ink);
  font-weight: 600;
}
.link {
  padding: 0;
  border: 0;
  background: none;
  color: var(--accent);
  font: inherit;
  cursor: pointer;
}
.link:hover {
  text-decoration: underline;
}
</style>
