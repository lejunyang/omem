<script setup lang="ts">
import { computed } from "vue";
import HelpTip from "../../../ui/HelpTip.vue";
import UiCheckbox from "../../../ui/UiCheckbox.vue";
import UiSelect from "../../../ui/UiSelect.vue";
import { assistSwitch, builtinIds, groupPoints, isAssist, lockedBy, pointTip, rolePoints, type Capability, type Point, type RoleBook } from "../lib/capability-areas";
import type { Assist } from "../lib/member-assist";
import type { User } from "../lib/member-details";

/**
 * What a role holds, as boxes grouped by what they are about, each explained in a tooltip. A box that something
 * already ticked brings along (阅读空间 and 看材料) shows ticked and locked, naming what gives it, instead of an
 * empty box for something the role does have. The settings are a row per area, 看 and 改 beside it.
 */
const props = defineProps<{
  catalog: Capability[]; book: RoleBook; scope: "space" | "global"; defaults: Assist | null; users: User[];
}>();
const permissions = defineModel<string[]>({ required: true });
const emit = defineEmits<{ open: [id: string] }>();

const points = computed(() => rolePoints(props.catalog, props.book, props.scope));
const builtin = computed(() => builtinIds(props.book));
/** `settings.<area>.view` / `.edit` leave the boxes for the rows below them. */
const areaOf = (p: Point) => (p.cap ? /^settings\.([a-z]+)\.(?:view|edit)$/.exec(p.key)?.[1] : undefined);
const groups = computed(() => groupPoints(points.value).map(g => {
  const boxes = g.points.filter(p => !areaOf(p)).map(box);
  const areas = [...new Set(g.points.flatMap(p => areaOf(p) ?? []))].map(id => {
    const [view, edit] = ["view", "edit"].map(a => g.points.find(p => p.key === `settings.${id}.${a}`)).map(p => p && box(p));
    return { id, label: (view ?? edit)!.point.name.replace(/^[看改]|设置$/g, ""), view, edit, tip: [view?.point.description, edit?.point.description].filter((t): t is string => !!t) };
  });
  const all = [...boxes, ...areas.flatMap(a => [a.view, a.edit])].filter(b => !!b);
  return { ...g, boxes, areas, on: all.filter(b => b.on).length, total: all.length };
}));
function box(point: Point) {
  const locked = lockedBy(point, permissions.value, props.book, props.scope);
  return { point, locked, on: !!locked || permissions.value.includes(point.key), tip: [...pointTip(point, points.value, builtin.value), locked].filter(Boolean) };
}
/** Changing an area takes seeing it, so the two are ticked and cleared together that way round. */
function toggle(key: string, on: boolean) {
  const next = new Set(permissions.value);
  if (on) next.add(key);
  else next.delete(key);
  const area = /^(settings\.[a-z]+)\.(view|edit)$/.exec(key);
  if (area?.[2] === "edit" && on && !lockedKey(`${area[1]}.view`)) next.add(`${area[1]}.view`);
  if (area?.[2] === "view" && !on) next.delete(`${area[1]}.edit`);
  permissions.value = [...next];
}
const lockedKey = (key: string) => groups.value.some(g => g.areas.some(a => a.view?.point.key === key && a.view.locked));

const assist = computed(() => props.catalog.filter(isAssist));
const people = computed(() => props.users.filter(u => !u.disabledAt && u.role !== "owner" && u.status === "active").map(u => ({ value: u.id, label: u.name })));
function defaultText(c: Capability) {
  const key = assistSwitch(c.key);
  const value = key && props.defaults?.[key];
  return value === undefined ? "没取到默认值" : value ? "默认开" : "默认关";
}
</script>

<template>
  <div class="points">
    <p class="small muted lead">{{ scope === "global" ? "带“所有空间”的不用先把人加进空间；其余和空间有关的，只在他进得去的空间里生效。" : "这些权限只在分配了这个角色的空间里生效。" }}</p>
    <section v-for="g in groups" :key="g.id" class="group" :aria-label="g.label">
      <h4 class="name">{{ g.label }}<span class="count" :aria-label="`${g.total} 项里有 ${g.on} 项`">{{ g.on }}/{{ g.total }}</span></h4>
      <div class="boxes">
        <HelpTip v-for="b in g.boxes" :key="b.point.key" class="box" :class="{ alone: g.areas.length }" skip-tab :text="b.tip">
          <UiCheckbox :model-value="b.on" :disabled="!!b.locked" size="sm" :aria-label="b.point.name" @change="on => toggle(b.point.key, on)">{{ b.point.name }}<span v-if="b.point.everywhere" class="every">所有空间</span></UiCheckbox>
        </HelpTip>
        <div v-for="a in g.areas" :key="a.id" class="area">
          <HelpTip :text="a.tip"><span class="area-name">{{ a.label }}</span></HelpTip>
          <UiCheckbox v-if="a.view" :model-value="a.view.on" :disabled="!!a.view.locked" size="sm" :aria-label="a.view.point.name" :title="a.view.locked || undefined" @change="on => toggle(a.view!.point.key, on)">看</UiCheckbox>
          <UiCheckbox v-if="a.edit" :model-value="a.edit.on" :disabled="!!a.edit.locked" size="sm" :aria-label="a.edit.point.name" :title="a.edit.locked || undefined" @change="on => toggle(a.edit!.point.key, on)">改</UiCheckbox>
        </div>
      </div>
    </section>
    <section v-if="assist.length" class="group" aria-label="不跟角色走的">
      <h4 class="name">不跟角色走的</h4>
      <div class="apart small">
        <HelpTip v-for="c in assist" :key="c.key" :text="c.description"><span>{{ c.name }}<span class="muted"> · {{ defaultText(c) }}</span></span></HelpTip>
        <span class="apart-links">
          <RouterLink to="/settings?card=member-assist">改默认值</RouterLink>
          <UiSelect v-if="people.length" model-value="" :options="people" size="sm" width="150px" placeholder="给某个人单独设" aria-label="给某个人单独设" @change="id => emit('open', id)" />
        </span>
      </div>
    </section>
  </div>
</template>

<style scoped>
.points {
  display: grid;
  min-width: 0;
}
.lead {
  margin: 0 0 8px;
}
/* The group's name beside its boxes, so the eye finds the group first and reads across. */
.group {
  display: grid;
  grid-template-columns: 112px minmax(0, 1fr);
  gap: 6px 16px;
  padding: 12px 0;
  border-top: 1px solid var(--line);
}
.name {
  margin: 0;
  display: flex;
  align-items: baseline;
  align-content: flex-start;
  flex-wrap: wrap;
  gap: 0 6px;
  font-size: 13px;
  font-weight: 650;
  line-height: 22px;
}
.count {
  font-size: 12px;
  font-weight: 400;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
}
.boxes {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(100%, 210px), 1fr));
  align-items: center;
  gap: 6px 14px;
  min-width: 0;
}
.box {
  justify-self: start;
  font-size: 13.5px;
  line-height: 20px;
}
/* 管理设置 stands over the areas it brings along. */
.alone {
  grid-column: 1 / -1;
}
.every {
  margin-left: 6px;
  font-size: 12px;
  color: var(--muted);
}
.area {
  display: grid;
  grid-template-columns: 96px auto auto;
  justify-content: start;
  align-items: center;
  gap: 14px;
  font-size: 13.5px;
  line-height: 20px;
}
.apart {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 16px;
  min-width: 0;
}
.apart-links {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 12px;
}
@media (max-width: 640px) {
  .group {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
