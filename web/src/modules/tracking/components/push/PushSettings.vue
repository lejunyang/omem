<script setup lang="ts">
import { computed } from "vue";
import { confirmDialog } from "../../../../lib/dialog";
import { fmtTime, relTime } from "../../../../store";
import Icon from "../../../../ui/Icon.vue";
import UiCheckbox from "../../../../ui/UiCheckbox.vue";
import UiSegmented from "../../../../ui/UiSegmented.vue";
import UiSelect from "../../../../ui/UiSelect.vue";
import SetCard from "../../../settings/components/SetCard.vue";
import SetRow from "../../../settings/components/SetRow.vue";
import { KIND, TIMES, type Direct, type PushPatch, type Switch } from "../../lib/push";
import { WEEK, type Settings } from "../../lib/settings";

/** 机器人往群里说什么（docs/v2/loops/team-tracking.md 第 5 节）：三种各自打开，哪些提醒要说逐种勾，每条先给谁看。选了就存。 */
const props = defineProps<{
  settings: Settings; /** 选好推送群没有。 */ chosen: boolean; owner: string; mine: boolean; busy: boolean;
  save: (push: PushPatch) => Promise<boolean>; here: () => void; ask: (d: Direct) => void;
}>();
const push = computed(() => props.settings.push), pushing = computed(() => props.settings.pushing);
const signals = computed(() => {
  const given = props.settings.signals.given.filter(g => !props.settings.standards.off.includes(g.key)).map(g => ({ key: g.key, label: g.label, source: g.source }));
  return [...given, ...props.settings.standards.own.map(s => ({ key: `team:${s.id}`, label: s.name, source: "团队自己的标准" }))];
});
const times = computed(() => (TIMES.includes(push.value.status.at) ? TIMES : [push.value.status.at, ...TIMES]).map(t => ({ value: t, label: t })));
const pickDays = (days: string[]) => { if (days.length) void props.save({ status: { days } }); };
const tick = (k: "change" | "nudge", key: string, on: boolean) => void props.save({ [k]: { signals: on ? [...push.value[k].signals, key] : push.value[k].signals.filter(s => s !== key) } });
const managers = computed(() => pushing.value.managers.join("、"));
async function hand(v: "owner" | "managers") {
  if (v === "managers" && !await confirmDialog("交给空间管理者确认？", { message: `以后这个空间要发到群里的，由${managers.value}看过再发，不再给你看。随时可以收回来。`, okText: "交给他们" })) return;
  void props.save({ confirm: v });
}
const elsewhere = computed(() => pushing.value.elsewhere.map((k: Switch) => KIND[k]).join("、"));
</script>

<template>
  <SetCard title="推送和推进">
    <template #help>机器人在群里说什么。每条先私聊发给{{ push.confirm === "owner" ? owner : "空间管理者" }}看，点了才发，字可以改；当天 19 点前没处理就作废。只在工作日 10 点到 19 点说话，一个人一天最多被问 3 件，同一件事两个工作日内不重复。</template>
    <p v-if="!pushing.connected" class="set-link warn">还没接上飞书，打开了也发不出去。</p>
    <p v-if="elsewhere" class="set-link warn">{{ elsewhere }}是在别的设备上打开的，这台不发。<button type="button" class="btn ghost sm" :disabled="busy" @click="here">改由这台发</button>先在原来那台上关掉，不然会发两遍。</p>

    <SetRow label="整体状态发到推送群" :hint="chosen ? '每列几件、和上次比动了几件、哪些有提醒、哪些读不到。同一天只有一条，数据变了就改原来那条。' : '先在上面选好推送到哪个群。'">
      <UiCheckbox :model-value="push.status.on" switch size="sm" :disabled="busy || (!chosen && !push.status.on)" aria-label="整体状态发到推送群" @change="on => save({ status: { on } })" />
    </SetRow>
    <SetRow label="哪几天、几点发" :off="!push.status.on" hint="碰上节假日的那次不发。">
      <div class="when">
        <UiSelect multiple :model-value="push.status.days" size="sm" width="190px" :disabled="busy" aria-label="哪几天发" :options="WEEK.map(d => ({ value: d.id, label: d.label }))" @change="pickDays" />
        <UiSelect :model-value="push.status.at" size="sm" width="96px" :disabled="busy" aria-label="几点发" :options="times" @change="at => save({ status: { at } })" />
      </div>
    </SetRow>
    <SetRow label="重要变化发到推送群" :hint="chosen ? '需求上线了，和下面勾上的提醒新出现了。半小时内的合成一条，一天最多 3 条。' : '先在上面选好推送到哪个群。'">
      <UiCheckbox :model-value="push.change.on" switch size="sm" :disabled="busy || (!chosen && !push.change.on)" aria-label="重要变化发到推送群" @change="on => save({ change: { on } })" />
    </SetRow>
    <SetRow label="在需求群里找人推进" :hint="`有人在等他的，和下面勾上的提醒，在需求自己的群里 @ 那个人。一个群一天最多 2 条。${pushing.progress ? '每天问进度的话也改成先给人看。' : ''}`">
      <UiCheckbox :model-value="push.nudge.on" switch size="sm" :disabled="busy" aria-label="在需求群里找人推进" @change="on => save({ nudge: { on } })" />
    </SetRow>

    <section class="set-pad" aria-label="哪些提醒要说">
      <h4 class="section-title">哪些提醒要说</h4>
      <p v-if="!signals.length" class="muted small">现在没有提醒可选。先在“提醒的标准”里加，或者等插件给。</p>
      <div v-else class="signals">
        <div class="line head small muted" aria-hidden="true"><span /><span>发到推送群</span><span>在需求群找人</span></div>
        <div v-for="s in signals" :key="s.key" class="line">
          <span class="name">{{ s.label }}<span class="muted"> · {{ s.source }}</span></span>
          <span class="box" :class="{ dim: !push.change.on }"><UiCheckbox :model-value="push.change.signals.includes(s.key)" size="sm" :disabled="busy" :aria-label="`“${s.label}”发到推送群`" @change="on => tick('change', s.key, on)" /><span class="narrow small">发到推送群</span></span>
          <span class="box" :class="{ dim: !push.nudge.on }"><UiCheckbox :model-value="push.nudge.signals.includes(s.key)" size="sm" :disabled="busy" :aria-label="`“${s.label}”在需求群找人`" @change="on => tick('nudge', s.key, on)" /><span class="narrow small">在需求群找人</span></span>
        </div>
      </div>
    </section>

    <SetRow label="每条先给谁看" :hint="mine ? (managers ? `空间管理者是${managers}。` : '这个空间还没有别的管理者。') : `只有${owner}能改。`">
      <UiSegmented v-if="mine && managers" :model-value="push.confirm" size="sm" aria-label="每条先给谁看" :options="[{ value: 'owner', label: '我' }, { value: 'managers', label: '空间管理者' }]" @update:model-value="v => hand(v as 'owner' | 'managers')" />
      <span v-else class="small muted">{{ push.confirm === "owner" ? owner : "空间管理者" }}</span>
    </SetRow>
    <div v-if="pushing.direct.length" class="set-pad">
      <div class="small muted">这几种直接发，不先给人看</div>
      <div v-for="d in pushing.direct" :key="d.kind + d.chatId" class="direct">
        <span class="name">{{ KIND[d.kind] }} · {{ d.chat ?? "一个你看不到名字的群" }}<span class="muted small"> · {{ d.by }} <span :title="fmtTime(d.at)">{{ relTime(d.at) }}</span>同意的</span></span>
        <button type="button" class="btn ghost sm" :disabled="busy" @click="ask(d)"><Icon name="history" :size="13" />改回先确认</button>
      </div>
    </div>
  </SetCard>
</template>

<style scoped>
.warn { color: var(--warn); }
.when { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 6px; }
.section-title, .set-pad p { margin: 0; }
.signals { display: grid; gap: 2px; min-width: 0; }
.line { display: grid; grid-template-columns: minmax(0, 1fr) 92px 104px; align-items: center; gap: 4px 10px; padding: 3px 0; min-width: 0; font-size: 13.5px; }
.head { font-size: 12px; text-align: center; }
.name { min-width: 0; overflow-wrap: anywhere; }
.box { display: flex; align-items: center; justify-content: center; gap: 6px; }
.box.dim { opacity: 0.5; }
.narrow { display: none; color: var(--ink-2); }
.direct { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 4px 12px; min-width: 0; padding: 4px 0; font-size: 13.5px; }
@media (max-width: 640px) {
  .head { display: none; }
  .line { grid-template-columns: repeat(2, minmax(0, 1fr)); padding: 6px 0; }
  .line .name { grid-column: 1 / -1; }
  .line .box { justify-content: flex-start; }
  .narrow { display: inline; }
}
</style>
