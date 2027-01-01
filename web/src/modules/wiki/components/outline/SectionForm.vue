<script setup lang="ts">
import { computed } from "vue";
import UiCheckbox from "../../../../ui/UiCheckbox.vue";
import UiSelect from "../../../../ui/UiSelect.vue";
import WordTags from "../../../../ui/WordTags.vue";
import { chooseWriting, recheckOptions, viewLabels, writingChoices, type Section, type SectionForm } from "../../lib/outline";
import type { PageKind } from "../../lib/outline-state";

/** 一个栏目的全部规定，字段写成人要回答的问题。`pages` 给了才能选照着写的那一页（提议里还没有页面，不给）。 */
const form = defineModel<SectionForm>({ required: true });
const props = defineProps<{ sections: Section[]; editing?: string; kinds: PageKind[]; pages?: { slug: string; title: string }[] }>();
const choices = computed(() => writingChoices(props.sections, props.editing));
const writing = computed(() => [
  { value: "", label: "本栏单独设置" },
  ...choices.value.available
    .map(s => ({ value: s.id, label: `${s.name} · ${s.folder}/` })),
]);
const kindOptions = computed(() => {
  const list = props.kinds.map((k) => ({ value: k.kind, label: k.label, hint: k.describe === k.label ? undefined : k.describe }));
  return list.some((o) => o.value === form.value.kind) ? list : [...list, { value: form.value.kind, label: form.value.kind, hint: undefined }];
});
/** 先列这个目录里的页，别的排在后面。 */
const pageOptions = computed(() => {
  const inside = (slug: string) => !!form.value.folder && slug.startsWith(`${form.value.folder}/`);
  const list = [...(props.pages ?? [])].sort((a, b) => Number(inside(b.slug)) - Number(inside(a.slug))).map((p) => ({ value: p.slug, label: p.title, hint: p.slug }));
  const lost = form.value.sample && !list.some((o) => o.value === form.value.sample) ? [{ value: form.value.sample, label: form.value.sample, hint: "这一页已经不在了" }] : [];
  return [{ value: "", label: "不指定", hint: "只照下面的小节写" }, ...lost, ...list];
});
</script>

<template>
  <div class="form">
    <div v-if="writing.length > 1 || form.templateFrom" class="field">
      <span>文章写法</span>
      <UiSelect :model-value="form.templateFrom" :options="writing" aria-label="文章写法" width="100%" @update:model-value="chooseWriting(form, sections, $event)" />
      <span v-if="form.templateFrom" class="hint">页面类型、篇幅、小节和检查要求跟随所选栏目。改回单独设置会保留当前写法。</span>
      <span v-else class="hint">可以沿用其他栏目的写法。本栏的目录、适用用户、收录范围和样张各自设置。</span>
    </div>
    <p v-if="choices.followers.length" class="small muted">改动写法会同时影响 {{ choices.followers.join("、") }}，已写好的页面保留原文。</p>
    <div class="two">
      <label class="field"><span>栏目叫什么</span><input v-model="form.name" class="input" maxlength="40" placeholder="如 排查案例" /></label>
      <div class="field"><span>写成哪种页面</span><UiSelect v-model="form.kind" :disabled="!!form.templateFrom" aria-label="写成哪种页面" :options="kindOptions" /></div>
    </div>
    <span class="hint">目录树显示栏目名。只改名字时，保留下方的目录路径，原有链接仍能打开。</span>
    <label class="field">
      <span>用户会问什么</span>
      <textarea v-model="form.answers" class="textarea short" rows="2" maxlength="500" placeholder="如 出现某个现象时，先查什么、多半是什么原因、怎么处理" />
    </label>
    <label class="field">
      <span>什么时候该看这里</span>
      <input v-model="form.when" class="input" maxlength="120" placeholder="如 报错、不生效、看不到、为什么失败" />
      <span class="hint">写提问里会出现的说法，用顿号隔开。助手回答时靠它判断先翻哪个栏目。</span>
    </label>
    <div class="two">
      <label class="field"><span>收什么</span><textarea v-model="form.collect" class="textarea short" rows="3" maxlength="1000" placeholder="哪些材料、哪些事写进来" /></label>
      <label class="field"><span>不收什么</span><textarea v-model="form.skip" class="textarea short" rows="3" maxlength="1000" placeholder="如 没有结论的讨论" /></label>
    </div>
    <div class="field">
      <UiCheckbox v-model="form.definitions" aria-label="收录数据口径">收录数据口径</UiCheckbox>
      <span class="hint">只要有一个栏目勾选，助理就能在这个空间写入口径。全部取消后，已有口径仍保留。</span>
    </div>
    <div class="field">
      <div class="row wrap" role="group" aria-label="栏目下显示">
        <span>栏目下显示</span>
        <UiCheckbox v-for="(label, view) in viewLabels" :key="view" v-model="form.views" :value="view" :aria-label="label">{{ label }}</UiCheckbox>
      </div>
      <span class="hint">只改目录位置。多个栏目勾选同一项时，按提纲顺序放在第一个栏目下。都不勾选时，放在顶层。</span>
    </div>
    <div class="field">
      <span>写给谁看</span>
      <WordTags v-model="form.readers" label="添加一类用户" placeholder="输入用户类型，按回车添加" :max="8" :max-length="40" />
    </div>
    <div class="three">
      <label class="field">
        <span>页面放在哪个目录</span>
        <input v-model="form.folder" class="input mono" maxlength="200" spellcheck="false" placeholder="如 cases" />
      </label>
      <label class="field"><span>一页最多多少字</span><input v-model.number="form.chars" :readonly="!!form.templateFrom" class="input" type="number" inputmode="numeric" min="200" placeholder="不另外限制" /></label>
      <div class="field"><span>多久没核对就复查</span><UiSelect v-model="form.recheck" aria-label="多久没核对就复查" :options="recheckOptions(form.recheck)" /></div>
    </div>
    <div v-if="pages" class="field">
      <span>照着哪一页写</span>
      <UiSelect v-model="form.sample" aria-label="照着哪一页写" :options="pageOptions" />
      <span class="hint">新页的结构、详略和语气都照它。选一页你觉得写得好的。</span>
    </div>
    <label class="field">
      <span>每页分哪几节，每节写什么</span>
      <textarea v-model="form.body" :readonly="!!form.templateFrom" class="textarea body" spellcheck="false" maxlength="8000" />
      <span class="hint">“## ”开头的是小节标题，括号里写给助理看的说明，不会出现在页面上。</span>
    </label>
  </div>
</template>

<style scoped>
.form {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 14px;
}
.form p { margin: 0; overflow-wrap: anywhere; }
.two,
.three {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(240px, 100%), 1fr));
  align-items: start;
  gap: 14px;
}
.three {
  grid-template-columns: repeat(auto-fit, minmax(min(170px, 100%), 1fr));
}
.short {
  min-height: 0;
}
.body {
  min-height: 220px;
  font-family: var(--mono);
  font-size: 13px;
}
.field > .hint {
  font-size: 12px;
  font-weight: 400;
  color: var(--muted);
}
</style>
