<script setup lang="ts">
import { computed } from "vue";
import { bilingual as t } from "../../../lib/bilingual";
import UiCheckbox from "../../../ui/UiCheckbox.vue";
import UiSelect from "../../../ui/UiSelect.vue";
import { assistSwitch, groupCapabilities, isAssist, type Capability } from "../lib/capability-areas";
import type { Assist } from "../lib/member-assist";
import type { User } from "../lib/member-details";

const props = defineProps<{
  catalog: Capability[]; scope: "space" | "global"; defaults: Assist | null; users: User[];
}>();
const permissions = defineModel<string[]>({ required: true });
const emit = defineEmits<{ open: [id: string] }>();
const groups = computed(() => groupCapabilities(props.catalog.filter(c => !isAssist(c) && (props.scope === "global" || c.scope === "space"))));
const assist = computed(() => props.catalog.filter(isAssist));
const people = computed(() => props.users.filter(u => !u.disabledAt && u.role !== "owner" && u.status === "active").map(u => ({ value: u.id, label: u.name })));
function defaultText(c: Capability) {
  const key = assistSwitch(c.key);
  const value = key && props.defaults?.[key];
  return value === undefined ? t("未取得默认值", "Default unavailable") : value ? t("默认开", "On by default") : t("默认关", "Off by default");
}
</script>

<template>
  <p class="small muted">{{ scope === "global"
    ? t("空间权限在成员能读的空间里生效。", "Space permissions apply in the member’s readable spaces.")
    : t("以下权限只在分配这个角色的空间生效。", "These permissions apply only in the assigned space.") }}</p>
  <div v-for="group in groups" :key="group.label" class="stack tight">
    <strong class="small">{{ group.label }}</strong>
    <div class="choices">
      <div v-for="c in group.caps" :key="c.key">
        <UiCheckbox v-model="permissions" :value="c.key" size="sm" :aria-label="c.name" :title="c.description">{{ c.name }}</UiCheckbox>
        <span v-if="c.explicitOnly" class="badge">{{ t("需明确授予", "Explicit grant") }}</span>
        <p v-if="c.explicitOnly || c.key.startsWith('settings.members')" class="hint">{{ c.description }}</p>
      </div>
    </div>
  </div>
  <div v-if="assist.length" class="stack tight small">
    <strong>{{ t("成员的助手", "Member assistant") }}</strong>
    <span class="muted">{{ t("这两项由助手默认值和个人设置决定，角色不改变它们。", "Assistant defaults and personal settings control these options independently of roles.") }}</span>
    <div v-for="c in assist" :key="c.key">{{ c.name }} · {{ defaultText(c) }}</div>
    <div class="row wrap">
      <RouterLink to="/settings?card=member-assist">{{ t("查看默认设置", "View defaults") }}</RouterLink>
      <UiSelect v-if="people.length" model-value="" :options="people" size="sm" width="180px" :placeholder="t('为成员单独设置', 'Set for a member')" :aria-label="t('为成员单独设置', 'Set for a member')" @change="id => emit('open', id)" />
    </div>
  </div>
</template>

<style scoped>
.choices { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 220px), 1fr)); gap: 6px 12px; }
.choices > div { min-width: 0; overflow-wrap: anywhere; }
.badge { margin-left: 4px; }
</style>
