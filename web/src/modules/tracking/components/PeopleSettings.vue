<script setup lang="ts">
import { computed } from "vue";
import Icon from "../../../ui/Icon.vue";
import UiSelect from "../../../ui/UiSelect.vue";
import SetCard from "../../settings/components/SetCard.vue";
import type { Settings } from "../lib/settings";

/** 外部账号是哪位成员。选了就存：他名下的单子马上改归选的人。 */
const props = defineProps<{ settings: Settings; busy: boolean; save: (people: Settings["people"]) => Promise<boolean> }>();
const members = computed(() => props.settings.members.map(m => ({ value: m.id, label: m.name })));
/** 指定过的人后来进不来这个空间了，选择框里还写着他。 */
const optionsFor = (user: { id: string; name: string }) => (members.value.some(m => m.value === user.id) ? members.value : [...members.value, { value: user.id, label: `${user.name}（进不来这个空间）` }]);
function set(plugin: string, account: string, user: string | null) {
  const { [account]: _, ...rest } = props.settings.people[plugin] ?? {};
  void props.save({ ...props.settings.people, [plugin]: user ? { ...rest, [account]: user } : rest });
}
</script>

<template>
  <SetCard title="人的对应">
    <template #help>外部单子上的负责人是哪位成员，对上以后他名下的单子归他。按邮箱自动对上的不用管，这里只列没对上的和手动指定过的。</template>
    <p v-if="!settings.unmatched.length && !settings.assigned.length" class="set-link muted">单子上的负责人都按邮箱对上了，没有要指定的。</p>
    <div v-for="p in settings.unmatched" :key="`${p.plugin}:${p.id}`" class="set-row">
      <div class="set-row-text"><div class="set-row-label">{{ p.name }}</div><div class="set-row-hint">{{ [p.name !== p.id && p.id, p.email, `${p.items} 张单子`].filter(Boolean).join(" · ") }}</div></div>
      <div class="set-row-ctl"><UiSelect model-value="" size="sm" width="180px" placeholder="还没对应，选成员" :disabled="busy" :aria-label="`${p.name}是哪位成员`" :options="members" @change="v => set(p.plugin, p.id, v)" /></div>
    </div>
    <div v-for="p in settings.assigned" :key="`${p.plugin}:${p.id}`" class="set-row">
      <div class="set-row-text"><div class="set-row-label">{{ p.name }}</div><div class="set-row-hint">{{ p.name === p.id ? "" : `${p.id} · ` }}手动指定的</div></div>
      <div class="set-row-ctl">
        <UiSelect :model-value="p.user.id" size="sm" width="180px" :disabled="busy" :aria-label="`${p.name}是哪位成员`" :options="optionsFor(p.user)" @change="v => set(p.plugin, p.id, v)" />
        <button type="button" class="btn ghost sm icon" :disabled="busy" :aria-label="`去掉${p.name}的指定`" title="去掉" @click="set(p.plugin, p.id, null)"><Icon name="x" :size="14" /></button>
      </div>
    </div>
  </SetCard>
</template>
