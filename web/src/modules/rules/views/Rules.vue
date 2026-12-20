<script setup lang="ts">
import { moduleOn } from "../../../lib/caps";
import RichText from "../../../ui/RichText.vue";
import { computed, reactive } from "vue";
import RuleReplay from "../components/RuleReplay.vue";
import Icon from "../../../ui/Icon.vue";
import RuleTabs from "../components/RuleTabs.vue";
import RuleConditions from "../components/RuleConditions.vue";
import Skeleton from "../../../ui/Skeleton.vue";
import AiDefaults from "../../agent/components/AiDefaults.vue";
import UiCheckbox from "../../../ui/UiCheckbox.vue";
import UiSegmented from "../../../ui/UiSegmented.vue";
import UiSelect from "../../../ui/UiSelect.vue";
import FirstLookFields from "../components/FirstLookFields.vue";
import ListenLessons from "../../intake/components/ListenLessons.vue";
import SituationForm from "../../situations/components/SituationForm.vue";
import SituationRounds from "../../situations/components/SituationRounds.vue";
import { SITUATION_VERSUS, SITUATION_WHAT, situationForm, type SituationFormValue } from "../../intake/lib/listen";
import { firstLookLine } from "../lib/first-look";
import { fmtTime, relTime } from "../../../store";
import { type Action, quietLine, type Rule, followOf, pluginOf, ACTION_LABEL } from "../lib/rule-model";
import { useRuleEditor } from "../lib/rule-editor";
import { useRuleActions } from "../lib/rule-actions";

const follow = reactive<SituationFormValue>(situationForm(null));
const editor = useRuleEditor(follow);
const {
  router, rules, loading, options, selectedId, form, firings, openFirings, longSummary, toggleFiring,
  runAsCandidates, RUN_AS_LABEL, runAsOptions, runAsOf, runAsPeople, reaskRunAs, dirty, saving, drafting,
  followDetail, isFollow, loadFollow, unmakeFollow, ruleTabs, ruleTab, setTab,
  onTabKey, manualStart, readOnly, summaries, shownSummary, triggerLabel, actionLabel, mentions, wakes, watches,
  stopWatch, selectedWake, wakeRule, cancelWake, go, touch, flOptions, probeOptions, probeOf, setFirstLook, draft,
  save, toggle, contextOptions, convertible, toListen, remove, perms, checking, checkPermissions, test, testing,
  testChat, testAi, chatOptions, runTest, usesModel, judgeWithHint, judgeHint, EXAMPLES, startFrom,
} = editor;
const {
  replyOptions, agentReplyOptions, REPLY_HINT, spaceName, spaceOptions, destinationValue, conversationOptions,
  scheduleReplyOptions, specOptions, specAgent, accessHint, toggleAI, setAI, addPick, addAction, moveAction,
  meetingRule, docRule, objectRule, omemRule, triggerOptions, destRule, isOwner, SCRIPT_HINT, approvalOptions,
  delayUnit, setDelay, docLinks, clampInt, meetingKindOptions, setCallNames, confirmOptions, setConfirmation,
  targetChats, ORIGIN, forwardOptions, setForwardTarget, setWaitChat, addOptions, condFields, objectKindOptions,
  objectStatuses, setObjectKind, toggleObjectChange, toggleOmemType, toggleObjectStatus, fieldOps,
  meetingSpecOptions, onTrigger, toggleBot,
} = useRuleActions(editor);
/** 草稿按保存时的写法交给对比（空间也带上，否则旧版的空间会让结果看起来都变了）；还没建好的新群会话不带。 */
const replayDraft = computed(() => {
  const f = form.value;
  if (!f) return null;
  const conversation = f.conversationId && !f.conversationId.startsWith("group:") ? { conversationId: f.conversationId } : {};
  return { spaceId: f.spaceId, ...conversation, name: f.name || "对比", description: f.description || "对比", trigger: f.trigger, conditions: f.conditions, judge: f.judge, judgeWith: f.judgeWith, actions: f.actions };
});
const SPACE_HINT = "消息和第一次看到的群只看这个空间的会话，文档变化只看这个空间的文档，对象状态变化只看这个空间的事项，会议记录放进这个空间；交给 Agent 时它默认在这个空间里查资料，读不到别的空间的工作文件（两个空间相关时除外）。全局规则不限空间，在每个空间的规则列表里都会列出。";
</script>

<template>
  <!-- 看规则 only: the rules by name, what sets them off and what they do; nothing to change. -->
  <div v-if="readOnly" class="rules">
    <aside class="list-col">
      <div class="head ro-head">
        <strong class="ro-title">任务规则</strong>
        <span class="muted small">你只能看这些规则</span>
      </div>
      <div class="items">
        <Skeleton v-if="loading" :rows="5" />
        <template v-else>
          <div v-for="r in summaries" :key="r.id" class="li" :class="{ on: r.id === selectedId }">
            <button class="grow pick" type="button" @click="router.replace({ query: { id: r.id } })">
              <div class="row"><strong class="ellipsis">{{ r.name }}</strong><span v-if="followOf(r)" class="badge accent follow">持续跟进</span></div>
              <div class="muted small clamp">{{ r.description }}</div>
              <div v-if="r.quietStats" class="muted small">{{ quietLine(r.quietStats) }}</div>
              <div class="muted small">{{ spaceName(r.spaceId ?? undefined) }} · {{ triggerLabel(r.event) }} · {{ r.enabled ? "开着" : "关着" }}</div>
            </button>
          </div>
          <p v-if="!summaries.length" class="muted small hint">你能读的空间里还没有任务规则。</p>
        </template>
      </div>
    </aside>
    <main class="detail">
      <div v-if="!shownSummary" class="empty">
        <Icon name="zap" :size="34" />
        <h3>任务规则</h3>
        <p>每条规则是“遇到什么情况就做什么”。点左边一条看它在什么时候触发、触发后做什么。</p>
      </div>
      <div v-else class="page">
        <header class="dh row">
          <strong class="grow ro-name">{{ shownSummary.name }}</strong>
          <span class="badge" :class="{ ok: shownSummary.enabled }">{{ shownSummary.enabled ? "开着" : "关着" }}</span>
        </header>
        <p v-if="shownSummary.description" class="note">{{ shownSummary.description }}</p>
        <dl class="ro-facts">
          <dt>范围</dt><dd>{{ spaceName(shownSummary.spaceId ?? undefined) }}</dd>
          <dt>触发</dt><dd>{{ triggerLabel(shownSummary.event) || "—" }}</dd>
          <dt>动作</dt><dd>{{ (shownSummary.actions ?? []).map((a, i) => `${i + 1}. ${actionLabel(a.type)}`).join("　") || "—" }}</dd>
        </dl>
        <p class="muted small">条件和动作的细节只有能改规则的人看得到。</p>
      </div>
    </main>
  </div>
  <div v-else class="rules">
    <aside class="list-col">
      <div class="head row">
        <RuleTabs />
        <span class="spacer" />
        <button class="btn ghost sm icon" title="新建任务规则" aria-label="新建任务规则" @click="go({ new: '1' })"><Icon name="plus" :size="15" /></button>
      </div>
      <div class="items">
        <Skeleton v-if="loading" :rows="5" />
        <div v-for="r in rules" v-else :key="r.id" class="li" :class="{ on: r.id === selectedId }">
          <button class="grow pick" type="button" @click="go({ id: r.id! })">
            <div class="row"><strong class="ellipsis">{{ r.name }}</strong><span v-if="followOf(r)" class="badge accent follow" title="命中后开一次跟进">持续跟进</span><span v-if="r.createdBy === 'agent' && !r.enabled" class="badge">待确认</span></div>
            <div v-if="pluginOf(r)" class="muted small">来自插件 {{ pluginOf(r)!.name }}{{ r.enabled ? "，已启用" : "，还没启用" }}</div>
            <div class="muted small clamp">{{ followOf(r) ? (r.description !== r.name ? r.description : r.follow?.note) : r.description }}</div>
            <div v-if="r.quietStats" class="muted small">{{ quietLine(r.quietStats) }}</div>
            <div class="muted small">
              <span v-if="r.follow" title="每一次的事项和资料放在这个空间">{{ spaceName(r.follow.spaceId) }}</span>
              <span v-else :title="r.spaceId ? '只在这个空间的规则列表里出现' : '全局规则：在每个空间的规则列表里都会列出'">{{ spaceName(r.spaceId) }}</span>
              · 命中 {{ r.hits ?? 0 }} 次<template v-if="r.lastFiredAt"> · {{ relTime(r.lastFiredAt) }}</template>
            </div>
          </button>
          <UiCheckbox :model-value="r.enabled" switch size="sm" :aria-label="`启用 ${r.name}`" @change="toggle(r)" />
        </div>
        <p v-if="!loading && !rules.length" class="muted small hint">还没有任务规则。点 ＋ 新建，或对助理说“以后值班群里我被 @ 就把机器人拉进去”。</p>
        <div v-if="!loading && mentions" class="li fallback" title="排在所有规则之后：规则在这条消息上触发过或正等着处理它时不管；不能删除，在设置里开关和调整">
          <router-link class="grow pick" to="/settings?card=mentions">
            <div class="row"><span class="badge">最后</span><strong class="ellipsis">没有规则处理的、找你的消息 → 有人找你</strong></div>
            <div class="muted small clamp">有人 @ 你{{ mentions.p2p ? "或私聊你" : "" }}、{{ mentions.delayMinutes }} 分钟后你还没处理，又没有规则接手时：先分诊，再提醒你或交给助手查。</div>
            <div class="muted small">{{ mentions.enabled ? `已开启 · 今天分诊 ${mentions.today.triage}/${mentions.perDay.triage} 次，查背景 ${mentions.today.handle}/${mentions.perDay.handle} 次` : "已关闭" }} · 在设置 → 代你回复里调整</div>
          </router-link>
        </div>
        <template v-if="wakes.length">
          <div class="group muted small" title="Agent 为自己的后续工作设的，触发或到期后自动删除">临时唤醒</div>
          <div v-for="w in wakes" :key="w.id" class="li wake" :class="{ on: w.id === selectedWake?.id }">
            <button class="grow pick" type="button" @click="go({ wake: w.id })">
              <div class="row"><span class="badge">{{ w.kind === "timed" ? "定时" : "消息" }}</span><span class="muted small ellipsis">{{ w.setBy.agent }}</span></div>
              <div class="small clamp">{{ w.note }}</div>
              <div class="muted small clamp">{{ w.kind === "timed" ? `${fmtTime(w.at!)} 唤醒` : `${w.detail} · ${fmtTime(w.expiresAt!)} 失效` }}</div>
            </button>
            <button class="btn ghost sm icon" :title="`取消唤醒：${w.note}`" @click="cancelWake(w)"><Icon name="x" :size="14" /></button>
          </div>
        </template>
        <template v-if="watches.length">
          <div class="group row muted small" title="本人让助手看着的群：消息按批交给它，到期自动停止"><span class="grow">关注</span><router-link to="/" class="muted">全部</router-link></div>
          <div v-for="w in watches" :key="w.contextId" class="li wake">
            <router-link class="grow pick" :to="`/listen/${encodeURIComponent(w.contextId)}`">
              <div class="row"><span class="badge">关注</span><span class="ellipsis small">{{ w.name }}</span></div>
              <div v-if="w.note" class="small clamp">{{ w.note }}</div>
              <div class="muted small clamp">{{ w.chats.length > 1 ? `${w.chats.length} 个群 · ` : "" }}{{ w.spec === "assistant" ? "主助手" : w.spec }} · {{ w.batchMinutes ? `每 ${w.batchMinutes} 分钟一批` : "即时" }} · {{ w.expiresAt ? `${fmtTime(w.expiresAt)} 停止` : "直到取消" }}</div>
            </router-link>
            <button class="btn ghost sm icon" :title="`暂停关注：${w.name}`" @click="stopWatch(w)"><Icon name="x" :size="14" /></button>
          </div>
        </template>
      </div>
    </aside>

    <main class="detail">
      <div v-if="selectedWake" class="page">
        <header class="dh row">
          <span class="badge accent">{{ selectedWake.kind === "timed" ? "定时唤醒" : "消息唤醒" }}</span>
          <strong class="grow">临时唤醒</strong>
          <button class="btn sm danger" @click="cancelWake(selectedWake)"><Icon name="x" :size="14" />取消唤醒</button>
        </header>
        <p class="muted small">Agent 为自己后续的工作设的：{{ selectedWake.kind === "timed" ? "到时间" : "等到符合条件的消息" }}就在原来的会话里接着做，触发一次或到期后自动删除。这里只能查看和取消。</p>
        <section class="block">
          <div class="block-head"><h3>要做什么</h3></div>
          <div class="note">{{ selectedWake.note }}</div>
        </section>
        <section class="block">
          <div class="block-head"><h3>什么时候</h3></div>
          <div v-if="selectedWake.kind === 'timed'" class="small">{{ fmtTime(selectedWake.at!) }}（{{ relTime(selectedWake.at!) }}）</div>
          <template v-else>
            <div class="small">{{ wakeRule?.conditionText || selectedWake.detail }}</div>
            <div class="muted small">{{ fmtTime(selectedWake.expiresAt!) }} 前没等到就失效（{{ relTime(selectedWake.expiresAt!) }}）</div>
          </template>
        </section>
        <section class="block">
          <div class="block-head"><h3>谁设的、唤醒谁</h3></div>
          <div class="small">{{ selectedWake.setBy.agent }} 设的<template v-if="selectedWake.setBy.runId"> · <router-link :to="`/runs/${selectedWake.setBy.runId}`">设它的运行</router-link></template></div>
          <div class="small">
            <template v-if="selectedWake.target.spec">唤醒 Agent 档案 {{ selectedWake.target.spec }}，结果发回原会话</template>
            <template v-else>在原会话里接着做</template>
            <template v-if="selectedWake.target.conversationId"> · <router-link :to="`/ask/${selectedWake.target.conversationId}`">打开会话</router-link></template>
          </div>
        </section>
        <section v-if="wakeRule?.firings.length" class="block">
          <div class="block-head"><h3>触发记录</h3></div>
          <div v-for="f in wakeRule.firings" :key="f.id" class="firing small">
            <div class="muted">{{ fmtTime(f.at) }}</div>
            <div class="f-sum" :class="{ open: openFirings.has(f.id) }">{{ f.summary }}</div>
            <button v-if="longSummary(f.summary)" type="button" class="lnk small" :aria-expanded="openFirings.has(f.id)" @click="toggleFiring(f.id)">{{ openFirings.has(f.id) ? "收起" : "展开全部" }}</button>
          </div>
        </section>
      </div>

      <div v-else-if="!form" class="empty">
        <Icon name="zap" :size="34" />
        <h3>任务规则</h3>
        <p>用一句话说“遇到什么情况就做什么”：来了新消息、看到新群或到了某个时间，满足条件就交给 Agent 处理、拉机器人进群、优先采集或通知你。能写成条件的直接判断，写不成的请模型按原话判断。</p>
        <div class="examples">
          <button v-for="x in EXAMPLES" :key="x" class="example" type="button" @click="startFrom(x)">{{ x }}</button>
        </div>
        <div class="row wrap empty-acts">
          <button class="btn" @click="go({ new: '1' })"><Icon name="plus" :size="14" />新建规则</button>
          <button v-if="moduleOn('situations') && moduleOn('intake')" class="btn ghost" :title="SITUATION_WHAT" @click="go({ new: '1', follow: '1' })"><Icon name="plus" :size="14" />新建持续跟进的规则</button>
        </div>
      </div>

      <div v-else class="page">
        <header class="dh row">
          <input v-model="form.name" class="input title" placeholder="规则名" aria-label="规则名" @input="touch" />
          <span v-if="isFollow" class="badge accent follow">持续跟进</span>
          <UiCheckbox v-model="form.enabled" switch @change="touch">启用</UiCheckbox>
          <button class="btn sm primary" :disabled="saving || (!!form.id && !dirty)" @click="save">{{ saving && isFollow && !form.id ? "保存中…" : "保存" }}</button>
          <button v-if="form.id && convertible && !isFollow" class="btn ghost sm" :disabled="dirty" title="建一个同样看这些群的关注，规则停用或改成交给关注" @click="toListen">转成关注</button>
          <button v-if="form.id" class="btn ghost sm icon danger" title="删除" @click="remove"><Icon name="trash" :size="14" /></button>
        </header>
        <p v-if="isFollow" class="follow-note small">{{ SITUATION_WHAT }}<template v-if="!form.id"> {{ SITUATION_VERSUS }} <button type="button" class="lnk" @click="unmakeFollow">改成按步骤做的规则</button></template></p>

        <div v-if="ruleTabs.length" class="rtabs" role="tablist" aria-label="这条规则的几部分" @keydown="onTabKey">
          <button v-for="t in ruleTabs" :id="`rtab-${t.key}`" :key="t.key" type="button" role="tab" :aria-selected="ruleTab === t.key" :tabindex="ruleTab === t.key ? 0 : -1" :class="{ on: ruleTab === t.key }" @click="setTab(t.key)">{{ t.label }}</button>
        </div>

        <!-- 各次: the follow-ups this rule started -->
        <section v-if="isFollow && ruleTab === 'rounds'" class="tabpanel" role="tabpanel" aria-labelledby="rtab-rounds">
          <SituationRounds :context-id="followOf(form)!.contextId" :name="form.name" :active="form.enabled" />
        </section>
        <!-- 经验和案例: what listen-coach filed from them -->
        <section v-else-if="isFollow && ruleTab === 'lessons'" class="tabpanel" role="tabpanel" aria-labelledby="rtab-lessons">
          <ListenLessons v-if="followDetail" :context-id="followOf(form)!.contextId" :detail="followDetail" @changed="loadFollow(followOf(form)!.contextId, () => true)" />
          <Skeleton v-else :rows="4" />
        </section>

        <template v-if="!isFollow || ruleTab === 'settings'">
        <section v-if="isFollow" class="block">
          <div class="block-head"><h3>用一句话描述</h3><span class="muted small">可选：写了可以从它生成下面的条件</span></div>
          <textarea v-model="form.description" class="input" rows="2" maxlength="1000" placeholder="例如：项目 A 的演练群里机器人发“演练开始”，或演练记录表新增了一行" @input="touch" />
          <div class="row wrap">
            <button class="btn sm" :disabled="drafting" @click="draft"><Icon name="sparkles" :size="13" />{{ drafting ? "生成中…" : form.id ? "重新生成条件" : "生成条件" }}</button>
            <small class="muted grow">{{ manualStart ? "条件是你改过的：改这句话不会动下面的条件，要按它重来就点“重新生成条件”。" : form.id ? "下面的条件跟着这句话：改了它、没点生成就保存，保存时按新的说法重新生成。" : "也可以不写，直接在下面设触发和条件。交给 AI 判断时要写：模型按这句话判断。" }}</small>
          </div>
        </section>
        <section v-else class="block">
          <div class="block-head"><h3>规则原话</h3><span class="muted small">条件和动作都可以从这句话重新生成</span></div>
          <textarea v-model="form.description" class="input" rows="3" placeholder="例如：报警群里小王发报警卡片时，在卡片下开话题交给 alert-analyst 分析，需要关注就 @ 值班人" @input="touch" />
          <div class="row"><button class="btn sm" :disabled="drafting" @click="draft"><Icon name="sparkles" :size="13" />{{ drafting ? "生成中…" : form.id ? "按原话重新生成" : "从原话生成条件和动作" }}</button></div>
        </section>

        <section v-if="!isFollow" class="block">
          <div class="block-head"><h3>所属空间</h3></div>
          <div class="row wrap">
            <UiSelect :model-value="form.spaceId ?? ''" size="sm" width="220px" :options="spaceOptions('全局（不属于哪个空间）')" aria-label="所属空间" @update:model-value="(v) => ((form!.spaceId = String(v || '')), touch())" />
          </div>
          <small class="muted">{{ SPACE_HINT }}</small>
        </section>

        <section class="block">
          <div class="block-head"><h3>什么时候看</h3></div>
          <div class="row wrap">
            <!-- Seven kinds do not fit a phone's width: there the same choice is a dropdown, so the chosen one stays in view. -->
            <span class="trigger-seg"><UiSegmented v-model="form.trigger.event" size="sm" :options="triggerOptions" aria-label="触发" @change="onTrigger" /></span>
            <span class="trigger-pick"><UiSelect :model-value="form.trigger.event" size="sm" width="200px" :options="triggerOptions" aria-label="触发" @update:model-value="(v) => ((form!.trigger.event = v as Rule['trigger']['event']), onTrigger())" /></span>
            <UiSegmented v-if="form.trigger.event === 'message' && !isFollow" v-model="form.trigger.once" size="sm" :options="[{ value: 'event', label: '每条消息' }, { value: 'chat', label: '每个群只一次' }]" aria-label="触发次数" @change="touch" />
            <UiSegmented v-if="meetingRule" :model-value="form.trigger.meetingFrom ?? 'joined'" size="sm" :options="[{ value: 'joined', label: '我入会时' }, { value: 'group', label: '群里有人发起时' }, { value: 'both', label: '两种都算' }]" aria-label="哪些会议" @update:model-value="(v) => ((form!.trigger.meetingFrom = v === 'joined' ? undefined : (v as 'group' | 'both')), touch())" />
            <input v-if="form.trigger.event === 'schedule'" v-model="form.trigger.cron" class="input sm mono cron" placeholder="0 9 * * 1-5" aria-label="cron" @input="touch" />
          </div>
          <div v-if="form.trigger.event === 'message' && isFollow" class="row wrap">
            <UiCheckbox :model-value="!!form.trigger.fast" size="sm" title="每分钟用你的身份搜一次群里 @ 你和私聊的消息（按条件里“正文包含”的词搜），不等平常的采集" @change="(v) => ((form!.trigger.fast = v || undefined), touch())">快速检查（每分钟）</UiCheckbox>
          </div>
          <div v-if="form.trigger.event === 'message' && !isFollow" class="row wrap">
            <label class="row inline small">命中后等
              <input v-model.number="form.trigger.waitMinutes" class="input sm num" type="number" inputmode="numeric" min="0" max="1440" aria-label="等待分钟" @input="touch" />
              分钟再处理</label>
            <UiCheckbox v-model="form.trigger.unless" value="owner-engaged" size="sm" @change="touch">我已在这段讨论里就跳过</UiCheckbox>
            <UiCheckbox v-model="form.trigger.unless" value="answered" size="sm" @change="touch">已有人回复就跳过</UiCheckbox>
            <UiCheckbox :model-value="!!form.trigger.fast" size="sm" title="每分钟用你的身份搜一次群里 @ 你和私聊的消息（按条件里“正文包含”的词搜），不等平常的采集" @change="(v) => ((form!.trigger.fast = v || undefined), touch())">快速检查（每分钟）</UiCheckbox>
          </div>
          <small v-if="isFollow" class="muted">每次命中都交给这条规则：没有正在进行的那一次就开始一次；有的话，按对象和时间判断是并进去还是另开一次。</small>
          <small v-else-if="form.trigger.event === 'message'" class="muted">“每个群只一次”适合拉机器人、开始监听这类一次就够的事。等待和跳过在动手前看一眼这段讨论：你在话题里或半小时内在群里说过话，算“已在讨论里”。</small>
          <small v-else-if="form.trigger.event === 'schedule'" class="muted">cron 写法：分 时 日 月 周，例如 0 9 * * 1-5 是工作日早上 9 点。</small>
          <small v-else-if="meetingRule" class="muted">“我入会时”：你加入一场飞书视频会议时判断（用你的 lark-cli 登录接收入会事件），入会后十分钟内参会人变了会再判断一次。“群里有人发起时”：omem 的机器人所在的群里有人发起会议就判断，你不在会上也算，之后你进了同一场会不会再触发；你不在会上时，只有入会的机器人能读会中内容。每场会议对这条规则只触发一次，不写条件就是每场会议。</small>
          <template v-if="objectRule">
            <div class="row wrap">
              <span class="small">哪种对象</span>
              <UiSelect :model-value="form.trigger.objectKind ?? ''" size="sm" width="220px" :options="objectKindOptions" aria-label="对象类型" @update:model-value="(v) => setObjectKind(String(v || ''))" />
            </div>
            <div class="row wrap">
              <span class="small">哪些变化</span>
              <UiCheckbox :model-value="(form.trigger.objectChanges ?? ['status']).includes('status')" size="sm" @change="(v) => toggleObjectChange('status', v)">状态变了</UiCheckbox>
              <UiCheckbox :model-value="(form.trigger.objectChanges ?? ['status']).includes('updated')" size="sm" title="状态没变，但插件说它有更新：新的提交、新的评论……" @change="(v) => toggleObjectChange('updated', v)">有更新（状态没变）</UiCheckbox>
            </div>
            <div v-if="objectStatuses.length" class="row wrap">
              <span class="small">{{ (form.trigger.objectChanges ?? ['status']).includes('status') ? "变成" : "当时是" }}</span>
              <UiCheckbox v-for="s in objectStatuses" :key="s.id" :model-value="!!form.trigger.objectStatuses?.includes(s.id)" size="sm" @change="(v) => toggleObjectStatus(s.id, v)">{{ s.label }}</UiCheckbox>
              <small class="muted">{{ form.trigger.objectStatuses?.length ? "" : "不勾就是变成任何状态" }}</small>
            </div>
            <small class="muted">事项上挂的合并请求这类平台对象（{{ options.objectKinds?.length ? "由启用的插件提供" : "还没有启用带对象类型的插件" }}）变了时判断：omem 按插件定的间隔去读（插件有回调的，平台一通知就读），读到的状态和上次不一样就触发一次；“有更新”是状态没变、插件说它有新东西（新的提交、新的评论）。只看你能读的空间里的事项；上面选了空间就只看这个空间的事项。第一次挂上时读到的不算变化。</small>
          </template>
          <template v-if="omemRule">
            <div class="row wrap omem-types">
              <span class="small">哪些事</span>
              <UiCheckbox v-for="t in options.omemTypes ?? []" :key="t.type" :model-value="!!form.trigger.omemTypes?.includes(t.type)" size="sm" :title="t.type" @change="(v) => toggleOmemType(t.type, v)">{{ t.label }}</UiCheckbox>
            </div>
            <small class="muted">{{ form.trigger.omemTypes?.length ? "" : "至少选一种。" }}omem 自己的事：运行结束或失败、评审结束、交办应用或丢弃、提问被回答或失效、事项新建或改了状态、流程阶段变了、插件发了信号。条件里用 omem 的字段细分（运行类型、档案、新状态、事项、流程和阶段）。这类规则自己起的运行结束时不会再叫醒这类规则（防止互相叫醒）；同一件事在同一个状态上十分钟内只算一次。选了空间就只看这个空间里的。</small>
          </template>
          <template v-if="docRule">
            <textarea :value="(form.trigger.docs ?? []).join('\n')" class="input mono small" rows="3" placeholder="要盯的飞书文档、电子表格、多维表格或知识库页面的链接，一行一个；不填就看机器人订阅了的所有文档" aria-label="要盯的文档" @input="(e) => ((form!.trigger.docs = docLinks((e.target as HTMLTextAreaElement).value)), touch())" />
            <label class="row inline small">机器人订阅不了的，每
              <input :value="form.trigger.pollMinutes ?? 30" class="input sm num" type="number" inputmode="numeric" min="5" max="1440" aria-label="订阅不了时每隔多少分钟查一次" @input="(e) => ((form!.trigger.pollMinutes = Math.min(1440, Math.max(5, Number((e.target as HTMLInputElement).value) || 30))), touch())" />
              分钟用我的登录查一次更新</label>
            <small class="muted">机器人订阅文档后，有人编辑、改多维表格记录或字段、在评论里 @ 机器人时立即触发；连续的编辑合成一次（停下一分半钟后）。飞书只把编辑和表格变化发给文档的管理者：机器人不是管理者的，按上面的间隔用你的登录查最后修改时间，改过就读出改了什么再触发（不是即时的）。保存后下面会检查每篇是订阅上了还是定时查。</small>
          </template>
        </section>

        <section v-if="form.trigger.event !== 'schedule'" class="block">
          <div class="block-head"><h3>满足什么</h3></div>
          <div class="row wrap">
            <UiSegmented v-model="form.judge" size="sm" :options="[{ value: 'code', label: '按条件' }, { value: 'code+ai', label: '条件 + AI 确认' }, { value: 'ai', label: '交给 AI 判断' }]" aria-label="判断方式" @change="touch" />
            <small class="muted">{{ judgeHint }}</small>
          </div>
          <div v-if="usesModel" class="row wrap">
            <span class="small muted">用哪个模型判断</span>
            <UiSegmented :model-value="form.judgeWith ?? 'decision'" size="sm" :options="[{ value: 'decision', label: '决策模型优先' }, { value: 'general', label: '通用模型' }]" aria-label="用哪个模型判断" @change="(v: any) => { form!.judgeWith = v; touch(); }" />
            <small class="muted">{{ judgeWithHint }}</small>
          </div>
          <RuleConditions v-model="form.conditions" :fields="condFields" :ops="options.ops" :field-ops="fieldOps" @update:model-value="touch" />
        </section>

        <section v-if="isFollow" class="block">
          <div class="block-head"><h3>做什么</h3></div>
          <div class="action">
            <strong class="small">持续跟进</strong>
            <SituationForm v-model="follow" />
          </div>
        </section>
        <section v-else class="block">
          <div class="block-head"><h3>做什么</h3><span class="muted small">按顺序执行</span></div>
          <div v-for="(a, i) in form.actions" :key="i" class="action">
            <div class="row">
              <strong class="small">{{ i + 1 }}. {{ ACTION_LABEL[a.type] }}<template v-if="a.type === 'probe' && a.name">「{{ a.name }}」</template></strong>
              <span v-if="a.type === 'agent' && a.firstLook" class="muted small ellipsis">{{ firstLookLine(a, flOptions ?? undefined) }}</span>
              <span class="spacer" />
              <button class="btn ghost sm icon" type="button" title="上移" :disabled="i === 0" @click="moveAction(i, -1)">↑</button>
              <button class="btn ghost sm icon" type="button" title="删除" @click="form.actions.splice(i, 1), touch()"><Icon name="x" :size="13" /></button>
            </div>
            <template v-if="a.type === 'agent'">
              <div class="row wrap">
                <UiSelect v-model="a.spec" size="sm" width="180px" :options="specOptions" placeholder="交给谁" aria-label="Agent" @change="touch" />
                <UiSelect :model-value="a.space ?? ''" size="sm" width="170px" :options="spaceOptions('默认空间')" aria-label="在哪个空间里查资料" title="Agent 在哪个空间里查资料。默认：档案固定的空间，其次是上面选的空间，再次是消息所在群的空间" @update:model-value="(v) => ((a.space = String(v || '')), touch())" />
                <UiSegmented v-model="a.reply" size="sm" :options="destRule ? scheduleReplyOptions : agentReplyOptions" aria-label="回复方式" @change="touch" />
                <UiCheckbox v-if="!destRule && a.reply !== 'silent'" v-model="a.ownTopic" size="sm" :disabled="a.reply === 'none'" @change="touch">在消息下开话题</UiCheckbox>
              </div>
              <div class="row wrap">
                <UiCheckbox :model-value="!!a.hideThinking" size="sm" @change="v => { a.hideThinking = v; touch(); }">隐藏思考气泡</UiCheckbox>
                <UiCheckbox :model-value="a.merge !== false" size="sm" title="同一个群里，这条规则还在处理时再次触发，复用同一 Agent 会话；回复方式在下方选择" @change="v => { a.merge = v ? undefined : false; touch(); }">处理中再次触发时并入同一会话</UiCheckbox>
                <span class="small">失败时</span>
                <UiSelect :model-value="a.failureTo ?? 'owner'" :options="[{ value: 'owner', label: '通知本人' }, { value: 'chat', label: '发到群聊' }]" size="sm" width="150px" aria-label="失败时通知谁" @update:model-value="v => { a.failureTo = v; touch(); }" />
              </div>
              <div v-if="a.merge !== false" class="stack">
                <UiSegmented :model-value="a.mergeReply ?? 'combined'" :options="[{ value: 'combined', label: '合并回复' }, { value: 'separate', label: '每次触发分别回复' }]" size="sm" aria-label="连续触发的回复方式" @update:model-value="v => { a.mergeReply = v; touch(); }" />
                <small class="muted">{{ a.mergeReply === 'separate' ? '每次触发依次处理，复用前面的调查，各自完成任务并按上面的回复方式答复。' : '后续触发交给正在处理的一轮，可以一起给出结论。' }}</small>
              </div>
              <div v-if="destRule && (a.reply !== 'none' || a.failureTo === 'chat')" class="row wrap">
                <span class="small">发到</span>
                <UiSelect :model-value="destinationValue" size="sm" width="260px" :search-at="8" :options="conversationOptions" aria-label="结果发到哪个会话" @update:model-value="(v) => ((form!.conversationId = String(v || '')), touch())" />
              </div>
              <small v-if="destRule && (a.reply !== 'none' || a.failureTo === 'chat') && !form.conversationId" class="muted">尚未指定投递目标。请选择会话或已采集的群聊；向群里发送需要机器人已在群中。</small>
              <small class="muted">{{ destRule && a.reply !== 'none' ? (a.reply === 'auto' ? "结论直接发到选定的会话。" : "它要在群里说的话先变成给你确认的草稿，你点发送才发到这个群（话题）；结论另外发给你。") : REPLY_HINT[a.reply] }}</small>
              <div v-if="!destRule && a.reply !== 'none'" class="row wrap">
                <UiCheckbox :model-value="!!a.allowUrgent" size="sm" @change="(v) => ((a.allowUrgent = v), touch())">允许加急</UiCheckbox>
                <UiCheckbox :model-value="!!a.allowPrivate" size="sm" @change="(v) => ((a.allowPrivate = v), touch())">允许只给部分人看</UiCheckbox>
                <small class="muted">什么时候用、对谁用写在要求里，没写就不用</small>
              </div>
              <div class="row wrap">
                <UiCheckbox :model-value="!!a.ai" size="sm" @change="(v) => toggleAI(a, v)">指定 AI</UiCheckbox>
                <small class="muted">{{ a.ai ? "这条规则交出去的运行用下面选的后端、模型和思考强度。" : `不指定就用档案自己的设置${specAgent(a.spec) ? `（${specAgent(a.spec)}）` : ""}，按 设置 → 后端与模型 → 任务选型 可在开始前自动换成更合适的候选，出错时换兜底；模型写在要求里不会生效。` }}</small>
              </div>
              <AiDefaults v-if="a.ai" :model-value="{ agent: a.ai.profile, model: a.ai.model, effort: a.ai.effort }" :backends="options.backends ?? []" :default-backend="specAgent(a.spec)" @update:model-value="(v) => setAI(a, v)" @change="touch" />
              <div class="row wrap">
                <UiCheckbox :model-value="!!a.fullAccess" size="sm" @change="(v) => ((a.fullAccess = v || undefined), touch())">完全访问：命令不进沙箱、不经审批</UiCheckbox>
                <small class="muted">{{ a.fullAccess ? accessHint(a) : "不勾时跟这个 Agent 自己的设置（Agent 页里打开了完全访问就同样不进沙箱）；那里没开、这条规则又要联网排查（报警、值班）时在这里打开。交给别的 Agent 时它也照此运行。" }}</small>
              </div>
              <div class="stack tight">
                <div class="row wrap">
                  <span class="small">以谁的身份运行</span>
                  <UiSelect :model-value="a.runAs ?? []" multiple size="sm" width="260px" :options="runAsOptions" :search-at="6" placeholder="本人（默认）" aria-label="以谁的身份运行" @update:model-value="(v) => ((a.runAs = v.length ? v : undefined), touch())" />
                </div>
                <small class="muted">选了成员时，这一次运行会依次换成每个人：插件登记过的命令行（比如研发平台的）用他的登录跑，飞书以他的身份读。保存后机器人会问每个人同不同意，规则是在群里设的就在群里问，不然私聊问；没同意的人运行时跳过。</small>
                <div class="row wrap">
                  <UiCheckbox :model-value="!!a.runAsAnyone" size="sm" @change="(v) => ((a.runAsAnyone = v || undefined), touch())">任何同意过的成员</UiCheckbox>
                  <small class="muted">不用逐个列名：运行第一次要以某位成员的身份做时（比如卡片点了他的名），机器人私聊问他，他同意后才用。</small>
                </div>
                <div v-if="a.runAs?.length || a.runAsAnyone" class="row wrap">
                  <UiCheckbox :model-value="a.runAsFor === 'member'" size="sm" @change="(v) => ((a.runAsFor = v ? 'member' : undefined), touch())">为这位成员做</UiCheckbox>
                  <small class="muted">{{ a.runAsFor === "member" ? "换成谁，这一段就是在为谁做：只查他能看的空间，要批准的命令和通知都给他，结果你只在运行记录里看到。" : "不勾时只借他的登录查，结果和通知仍给你（比如汇总大家的周报）。" }}</small>
                </div>
                <div v-for="u in runAsPeople(a)" :key="u" class="row wrap run-as">
                  <span>{{ runAsOf(u)?.name ?? runAsCandidates.find((c) => c.id === u)?.name ?? u }}</span>
                  <span class="badge" :class="{ ok: runAsOf(u)?.status === 'granted' }">{{ runAsOf(u) ? RUN_AS_LABEL[runAsOf(u)!.status] : "保存后问他" }}</span>
                  <small v-if="runAsOf(u)?.reason" class="muted">{{ runAsOf(u)!.reason }}</small>
                  <button v-if="form?.id && runAsOf(u) && runAsOf(u)!.status !== 'granted'" class="btn ghost sm" @click="reaskRunAs(u)">再问一次</button>
                </div>
              </div>
              <div v-if="form.trigger.event === 'message' || a.firstLook" class="fast">
                <FirstLookFields :model-value="{ firstLook: a.firstLook, probes: a.probes, firstTo: a.firstTo }" where="rule" @change="(v) => setFirstLook(a, v)" />
                <small v-if="form.trigger.event !== 'message'" class="muted">这条规则不是由新消息触发的：没有消息可看，触发时照原来的路径直接交给 Agent。</small>
              </div>
              <textarea v-model="a.task" class="input" rows="2" placeholder="交给它的要求（触发的消息会自动附上），例如：分析报警，需要关注就 @ 值班人" @input="touch" />
            </template>
            <template v-else-if="a.type === 'probe'">
              <div class="row wrap">
                <UiSelect v-model="a.name" size="sm" width="240px" :options="probeOptions" :search-at="8" placeholder="选一个预查" aria-label="跑哪个预查" @change="touch" />
                <router-link to="/rules/probes" class="small">{{ probeOptions.length ? "管理预查库" : "去写一个预查" }}</router-link>
              </div>
              <small v-if="a.name && probeOf(a.name)" class="muted">{{ probeOf(a.name)!.description }}{{ probeOf(a.name)!.match ? "（消息不匹配它的条件就跳过）" : "" }}</small>
              <small v-else-if="a.name" class="err">预查库里没有「{{ a.name }}」，保存会被拒绝。</small>
              <small class="muted">当场在这台机器上跑这个预查（只读，拿不到 omem 的密钥）。它打印的结果交给后面的步骤：交给 Agent 的任务、模型判断的材料、通知和转发的正文；失败或超时不挡后面的步骤。</small>
            </template>
            <template v-else-if="a.type === 'context'">
              <div class="row wrap">
                <UiSelect v-model="a.context" size="sm" width="260px" :options="contextOptions" placeholder="选择关注" aria-label="关注" @change="touch" />
                <RouterLink v-if="a.context" class="small" :to="`/listen/${a.context}`">打开这个关注</RouterLink>
              </div>
              <UiCheckbox :model-value="!!a.adopt" size="sm" @update:model-value="(v: boolean | unknown[]) => { a.adopt = v === true || undefined; touch() }">把触发的群收进这个关注</UiCheckbox>
              <small class="muted">触发的事件进这个关注的会话，由它带着说明、案例和经验处理。{{ a.adopt ? "群收进来以后，之后的消息也送到这个关注；群里跟着的问题都结了、安静三天后放回。适合每次都是新群的场景（一单一群的值班群）。" : "" }}</small>
            </template>
            <template v-else-if="a.type === 'watch'">
              <div class="row wrap">
                <UiSelect v-model="a.spec" size="sm" width="200px" :options="specOptions.filter(s => s.value !== 'assistant')" placeholder="选择 Agent 档案" aria-label="Agent" @change="touch" />
                <UiSegmented v-model="a.on" size="sm" :options="[{ value: 'mention', label: '@ 时' }, { value: 'all', label: '每条' }, { value: 'keyword', label: '关键词' }]" aria-label="监听哪些" @change="touch" />
                <input v-if="a.on === 'keyword'" v-model="a.pattern" class="input sm" placeholder="正则" @input="touch" />
                <UiSegmented v-model="a.reply" size="sm" :options="replyOptions" aria-label="回复方式" @change="touch" />
              </div>
            </template>
            <template v-else-if="a.type === 'meeting-bot'">
              <div class="row wrap">
                <span class="small">拉进会的机器人</span>
                <UiCheckbox v-for="b in options.bots ?? []" :key="b.id" :model-value="a.bots.includes(b.id)" size="sm" @change="(v) => toggleBot(a, b.id, v)">{{ b.name }}</UiCheckbox>
                <small v-if="!options.bots?.length" class="muted">还没有飞书机器人：只能以你的身份记录</small>
              </div>
              <small v-if="!a.bots.length" class="muted">不拉机器人时只以你的身份读会中事件做记录，别人看不到。</small>
              <div class="row wrap">
                <span class="small">入会确认</span>
                <UiSelect :model-value="typeof a.confirm === 'object' ? 'condition' : a.confirm ? 'always' : 'never'" size="sm" width="200px" :options="confirmOptions" :disabled="!a.bots.length" aria-label="入会确认方式" @update:model-value="(v) => setConfirmation(a, String(v))" />
              </div>
              <template v-if="typeof a.confirm === 'object' && a.bots.length">
                <RuleConditions :model-value="a.confirm" :fields="condFields" :ops="options.ops" :field-ops="fieldOps" @update:model-value="(v) => ((a.confirm = v ?? { all: [] }), touch())" />
                <small class="muted">满足以上条件时先发卡片问你，否则直接加入。条件数据未知时也先问你；按本次入会触发时的数据判断。</small>
              </template>
              <div class="row wrap">
                <UiCheckbox v-model="a.record" size="sm" @change="touch">保存会议记录（转写、会中聊天、进出）</UiCheckbox>
                <UiCheckbox v-model="a.importShared" size="sm" @change="touch">导入会上共享的文档</UiCheckbox>
                <UiCheckbox v-model="a.leaveWithOwner" size="sm" :disabled="!a.bots.length" @change="touch">我离会时机器人一起离开</UiCheckbox>
                <UiCheckbox :model-value="a.notifyJoinFail !== false" size="sm" :disabled="!a.bots.length" @change="(v: boolean) => { a.notifyJoinFail = v; touch(); }">机器人没能入会时通知我</UiCheckbox>
              </div>
              <div class="row wrap">
                <span class="small">旁听</span>
                <UiSelect v-model="a.spec" size="sm" width="180px" :options="meetingSpecOptions" aria-label="旁听的 Agent" @change="touch" />
                <UiSelect v-if="a.spec" :model-value="a.space ?? ''" size="sm" width="170px" :options="spaceOptions('默认空间')" aria-label="在哪个空间里查资料" @update:model-value="(v) => ((a.space = String(v || '')), touch())" />
              </div>
              <small class="muted">{{ !a.spec ? "不旁听时只保存记录，会后整理进记忆和事项。" : a.listen === "after" ? "会中不看，会后读整场记录给你一份简短纪要：落到你头上的事、你能推进的下一步。" : "会中按下面的节奏看新说的话，把点你的名、要你表态、和你有关的决定和待办记下来，会后一起给你一份简短纪要。旁听只对你说，不在会里发言。" }}机器人入会所有参会人都能看到；会议要允许智能体加入。</small>
              <textarea v-if="a.spec" v-model="a.task" class="input" rows="2" placeholder="要它特别留意的，例如：涉及排期和人力的决定都告诉我" @input="touch" />
              <template v-if="a.spec">
                <div class="row wrap">
                  <span class="small">会中</span>
                  <UiSegmented :model-value="a.listen ?? 'window'" size="sm" :options="[{ value: 'window', label: '分段看' }, { value: 'after', label: '只在会后处理' }]" aria-label="会中怎么旁听" @update:model-value="(v) => ((a.listen = v as 'window' | 'after'), touch())" />
                  <template v-if="(a.listen ?? 'window') === 'window'">
                    <span class="row">
                      <span class="small">每</span>
                      <input :value="a.listenEvery ?? 5" class="input sm num" type="number" inputmode="numeric" min="1" max="60" aria-label="每隔几分钟看一次" @change="(e) => ((a.listenEvery = clampInt(e, 1, 60)), touch())" />
                      <span class="small">分钟，或攒满</span>
                      <input :value="a.listenLines ?? 60" class="input sm num" type="number" inputmode="numeric" min="10" max="500" aria-label="攒满几行提前看" @change="(e) => ((a.listenLines = clampInt(e, 10, 500)), touch())" />
                      <span class="small">行</span>
                    </span>
                  </template>
                </div>
                <template v-if="(a.listen ?? 'window') === 'window'">
                  <div class="row wrap">
                    <UiCheckbox :model-value="a.listenPrefilter !== false" size="sm" @change="(v) => ((a.listenPrefilter = v), touch())">先预筛</UiCheckbox>
                    <span class="row">
                      <span class="small">同一会话最多连看</span>
                      <input :value="a.listenRollover ?? 8" class="input sm num" type="number" inputmode="numeric" min="2" max="50" aria-label="同一个 Agent 会话最多连着看几段" @change="(e) => ((a.listenRollover = clampInt(e, 2, 50)), touch())" />
                      <span class="small">段</span>
                    </span>
                  </div>
                  <small class="muted">预筛用设置 → 后端与模型 → 决策 里的决策模型判断这一段有没有和你有关的，没配置决策模型时每段都看；跳过的这一段会和下一段一起再判断。连看的几段共用一个 Agent 会话，缓存命中好；到了段数换新会话，带上前面记下的事。</small>
                </template>
                <div class="row wrap">
                  <UiCheckbox :model-value="!!a.proactive" size="sm" @change="(v) => ((a.proactive = v), touch())">会上主动查</UiCheckbox>
                  <template v-if="a.proactive">
                    <UiSelect :model-value="a.meetingKind ?? 'auto'" size="sm" width="240px" :options="meetingKindOptions" aria-label="会议性质" @update:model-value="(v) => ((a.meetingKind = v as 'auto' | 'problem' | 'review' | 'other'), touch())" />
                    <span class="row">
                      <span class="small">每场最多</span>
                      <input :value="a.proactiveMax ?? 5" class="input sm num" type="number" inputmode="numeric" min="1" max="20" aria-label="每场会最多主动查几条" @input="(e) => ((a.proactiveMax = Math.min(20, Math.max(1, Math.round(Number((e.target as HTMLInputElement).value) || 1)))), touch())" />
                      <span class="small">条</span>
                    </span>
                  </template>
                </div>
                <small v-if="a.proactive" class="muted">旁听时找出会上提到、查得清的点（排查会查代码逻辑、最近的改动和数据；需求评审查现状、提方案里没说清的问题），按你的权限查，查到的先发卡片给你；会里有机器人时卡片上可以点“发到会里”。做法在内置技能 meeting-assist，可以按你的习惯改。</small>
              </template>
              <div class="row wrap">
                <UiCheckbox v-model="a.answer" size="sm" :disabled="!a.bots.length" @change="touch">回答会上叫机器人的提问</UiCheckbox>
              </div>
              <template v-if="a.answer && a.bots.length">
                <div class="row wrap">
                  <span class="row">
                    <span class="small">谁问才答</span>
                    <UiSegmented :model-value="a.answerFrom ?? 'all'" size="sm" :options="[{ value: 'all', label: '所有参会人' }, { value: 'owner', label: '只有我' }]" aria-label="谁问才答" @update:model-value="(v) => ((a.answerFrom = v as 'all' | 'owner'), touch())" />
                  </span>
                  <span class="row">
                    <span class="small">发出前</span>
                    <UiSegmented :model-value="a.answerMode ?? 'draft'" size="sm" :options="[{ value: 'draft', label: '先给我看' }, { value: 'auto', label: '直接发' }]" aria-label="发出前要不要给我看" @update:model-value="(v) => ((a.answerMode = v as 'draft' | 'auto'), touch())" />
                  </span>
                  <span class="row">
                    <span class="small">每场最多</span>
                    <input :value="a.answerMax ?? 5" class="input sm num" type="number" inputmode="numeric" min="1" max="30" aria-label="每场会最多回答几次" @input="(e) => ((a.answerMax = Math.min(30, Math.max(1, Math.round(Number((e.target as HTMLInputElement).value) || 1)))), touch())" />
                    <span class="small">次</span>
                  </span>
                </div>
                <div class="row wrap">
                  <span class="row">
                    <span class="small">也叫它</span>
                    <input :value="(a.answerNames ?? []).join('、')" class="input sm" style="width: 180px" placeholder="例如：助理、小 o" aria-label="机器人的其他叫法" @change="(e) => (setCallNames(a, (e.target as HTMLInputElement).value), touch())" />
                  </span>
                  <UiCheckbox :model-value="!!a.answerSpoken" size="sm" @change="(v) => ((a.answerSpoken = v), touch())">说话时叫它也算</UiCheckbox>
                </div>
                <div class="row wrap">
                  <span class="small">谁来查</span>
                  <UiSegmented :model-value="a.answerBy ?? 'assistant'" size="sm" :options="[{ value: 'assistant', label: '主助手' }, { value: 'guest', label: '只读开放空间' }]" aria-label="谁来查" @update:model-value="(v) => ((a.answerBy = v as 'assistant' | 'guest'), touch())" />
                </div>
                <small class="muted">会中聊天里写到机器人的名字或上面的叫法{{ a.answerSpoken ? "，或说话时叫到它（靠语音转写，可能听错）" : "" }}，先由决策模型判断是不是在问它，再{{ (a.answerBy ?? "assistant") === "assistant" ? "由主助手按你的权限查（代码、文档、数据、事项和你挂的技能）" : "只查会议所在的空间和你对访客开放的空间" }}，两三句、200 字以内。{{ (a.answerMode ?? "draft") === "draft" ? "答案先发到你和机器人的私聊，你点“发到会里”才发出。" : (a.answerBy ?? "assistant") === "assistant" ? "直接发到会里：主助手能读你的个人资料，它被要求不在会上说私事，但发出前没人把关。两次回答至少隔一分钟。" : "直接发到会里，先回一个“稍等”表情；两次回答至少隔一分钟。" }}你在会中聊天里发 /ai 停 就不再回答，/ai 继续 恢复。</small>
              </template>
            </template>
            <template v-else-if="a.type === 'notify'">
              <UiCheckbox v-model="a.urgent" size="sm" @change="touch">紧急（夜间也推送）</UiCheckbox>
            </template>
            <template v-else-if="a.type === 'delay'">
              <div class="row wrap">
                <span class="small">等</span>
                <input :value="a.minutes / delayUnit(a.minutes)" class="input sm num" type="number" inputmode="numeric" min="1" aria-label="等多久" @input="(e) => setDelay(a, Number((e.target as HTMLInputElement).value), delayUnit(a.minutes))" />
                <UiSelect :model-value="delayUnit(a.minutes)" size="sm" width="96px" :options="[{ value: 1, label: '分钟' }, { value: 60, label: '小时' }, { value: 1440, label: '天' }]" aria-label="单位" @update:model-value="(u) => setDelay(a, a.minutes / delayUnit(a.minutes), Number(u))" />
                <span class="small">再做后面的动作</span>
              </div>
              <small class="muted">后面的动作按触发时的规则和事件做；规则停用或删除就不做了。</small>
            </template>
            <template v-else-if="a.type === 'check'">
              <textarea v-model="a.question" class="input" rows="2" placeholder="要模型判断的问题，例如：这次改动是否涉及上线时间或负责人？" @input="touch" />
              <small class="muted">模型看事件、讨论和前面动作的结果回答“是”或“否”；“否”就不做后面的动作，判断写进触发记录。</small>
            </template>
            <template v-else-if="a.type === 'script'">
              <div class="row wrap">
                <UiSegmented v-model="a.runtime" size="sm" :options="[{ value: 'node', label: 'Node' }, { value: 'python', label: 'Python' }, { value: 'bash', label: 'Bash' }]" aria-label="脚本语言" @change="touch" />
                <label class="row inline small">最长
                  <input v-model.number="a.timeoutSec" class="input sm num" type="number" inputmode="numeric" min="1" max="3600" aria-label="最长运行秒数" @input="touch" />
                  秒</label>
              </div>
              <textarea v-model="a.code" class="input mono small code" rows="8" spellcheck="false" :aria-label="SCRIPT_HINT[a.runtime] + ' 脚本'" @input="touch" />
              <small class="muted">在运行 omem 的这台机器上用 {{ SCRIPT_HINT[a.runtime] }} 执行。事件是 JSON：在环境变量 OMEM_EVENT 里，也从标准输入传进来，不会拼进代码。脚本拿不到 omem 的密钥和令牌，输出记在运行里，失败会通知你。{{ isOwner ? "" : "只有本人能保存带脚本的规则。" }}</small>
              <div class="row wrap">
                <span class="small">执行前</span>
                <UiSelect :model-value="a.approval.by" size="sm" width="160px" :options="approvalOptions" aria-label="谁批准" @update:model-value="(v) => ((a.approval = { ...a.approval, by: v as typeof a.approval.by }), touch())" />
                <input v-if="a.approval.by === 'person'" v-model="a.approval.person" class="input sm" placeholder="审批人的邮箱或飞书名字" aria-label="审批人" @input="touch" />
              </div>
              <textarea v-if="a.approval.by === 'ai'" v-model="a.approval.hint" class="input" rows="2" placeholder="怎么找审批人，例如：改这篇文档的人的直属负责人；找不到就我批准" @input="touch" />
              <small class="muted">{{ a.approval.by === "none" ? "不批准就直接执行：只在你确定脚本对任何触发都安全时这样选。" : a.approval.by === "ai" ? "模型从这次的事件里找出审批人，找不到时由你批准。" : "机器人私聊审批人一张卡片，列出规则、触发的事件和脚本，点“执行”才执行；3 天内没人处理就作废。" }}</small>
            </template>
            <template v-else-if="a.type === 'forward'">
              <div class="row wrap">
                <UiSelect :model-value="a.to.kind === 'origin' ? ORIGIN : a.to.chatId" size="sm" width="300px" :search-at="8" :options="forwardOptions" placeholder="转发到哪个群或私聊" aria-label="转发目标" @update:model-value="(v) => setForwardTarget(a, String(v || ''))" />
              </div>
              <input v-model="a.note" class="input" placeholder="附言（可选），会写在转发内容前面" @input="touch" />
              <small class="muted">{{ a.to.kind === "origin" ? "把前面“等某个会话的新消息”等到的那条发回给提问的人：群里回复在触发的消息下（机器人不在群里先用你的身份拉进去）；私聊则用你的身份建一个你、对方和机器人的群发进去，之后同一个人复用这个群。" : a.to.kind === "p2p" ? "机器人不能在私聊里发言：第一次转发时用你的身份建一个你、对方和机器人的群，之后都发到这个群。" : "用机器人发到这个群，带上来源和发送人；机器人不在群里时先用你的身份把它拉进去。" }}{{ options.botReady ? "" : "还没配置飞书机器人。" }}</small>
            </template>
            <template v-else-if="a.type === 'wait-message'">
              <div class="row wrap">
                <UiSelect :model-value="a.chatId" size="sm" width="300px" :search-at="8" :options="targetChats" placeholder="等哪个会话（比如验证码机器人的私聊）" aria-label="等哪个会话" @update:model-value="(v) => setWaitChat(a, String(v || ''))" />
                <label class="row inline small">最多等
                  <input v-model.number="a.minutes" class="input sm num" type="number" inputmode="numeric" min="1" max="30" aria-label="最多等几分钟" @input="touch" />
                  分钟</label>
              </div>
              <div class="row wrap">
                <input v-model="a.contains" class="input sm" placeholder="要包含的词，比如 验证码" aria-label="要包含的词" @input="touch" />
                <input v-model="a.matches" class="input sm mono" placeholder="或正则，比如 \d{4,6}" aria-label="正则" @input="touch" />
                <span class="small">没等到时</span>
                <UiSegmented :model-value="a.onTimeout" size="sm" :options="[{ value: 'notify', label: '通知我' }, { value: 'none', label: '不做' }]" aria-label="没等到时" @update:model-value="(v: any) => ((a.onTimeout = v), touch())" />
              </div>
              <small class="muted">触发后每 10 秒读一次这个会话，等触发之后的第一条符合的新消息；等到了，后面的动作处理这一条（比如“转发到 · 回到触发的会话”）。</small>
            </template>
            <p v-else-if="a.type === 'invite-bot'" class="muted small">以你的身份把 omem 的机器人加进这个群（只加机器人，不发消息）。{{ options.botReady ? "" : "还没配置飞书机器人。" }}</p>
            <p v-else class="muted small">把这个群设为与你有关：立刻采集一次，之后每次都读并交给整理（免打扰的群也读）。</p>
          </div>
          <UiSelect v-model="addPick" size="sm" width="160px" placeholder="＋ 添加动作" :options="addOptions" aria-label="添加动作" @change="addAction" />
        </section>

        <section v-if="(meetingRule || docRule) && form.id" class="block">
          <div class="block-head">
            <h3>飞书权限</h3>
            <span class="muted small">{{ docRule ? "订阅文档变化用机器人自己的应用" : "入会事件用你的 lark-cli 登录，入会和读会议用机器人自己的应用" }}</span>
            <span class="spacer" />
            <button class="btn ghost sm" :disabled="checking" @click="checkPermissions(form.id!)">{{ checking ? "检查中…" : "重新检查" }}</button>
          </div>
          <Skeleton v-if="checking && !perms" :rows="2" />
          <template v-else-if="perms">
            <div v-for="(x, i) in perms.issues" :key="`i${i}`" class="perm err small">
              <div><strong>{{ x.who }}</strong>：{{ x.problem }}<template v-if="x.scopes?.length">（<code>{{ x.scopes.join("、") }}</code>）</template></div>
              <a v-if="x.link" :href="x.link" target="_blank" rel="noopener">{{ x.linkText ?? "打开" }}</a>
            </div>
            <div v-for="(x, i) in perms.ok" :key="`o${i}`" class="ok small">✓ {{ x }}</div>
            <div v-for="(x, i) in perms.notes" :key="`n${i}`" class="muted small">注意：{{ x }}</div>
            <p v-if="!perms.issues.length" class="muted small">没有发现缺的权限。</p>
          </template>
        </section>

        <section v-if="form.trigger.event === 'message' || meetingRule" class="block">
          <div class="block-head"><h3>{{ meetingRule ? "用最近的会议试一试" : "用最近的消息试一试" }}</h3><span class="muted small">{{ meetingRule ? "只看不做：omem 记下的你最近加入的会议里哪些会命中" : "只看不做：最近三天采集到的消息里哪些会命中" }}</span></div>
          <div class="row wrap">
            <UiSelect v-if="!meetingRule" v-model="testChat" size="sm" width="220px" :options="chatOptions" :search-at="8" aria-label="会话" />
            <UiCheckbox v-if="form.judge !== 'code'" v-model="testAi" size="sm">请模型判断（抽样 5 条）</UiCheckbox>
            <button class="btn sm" :disabled="testing" @click="runTest">{{ testing ? "试运行中…" : "试一试" }}</button>
          </div>
          <template v-if="test">
            <p class="muted small">看了 {{ test.checked }} 条，命中 {{ test.matches.length }} 条。{{ test.note }}</p>
            <div v-for="m in test.matches" :key="m.messageId" class="hit small">
              <div class="row"><strong class="ellipsis">{{ m.chat }}</strong><span class="muted">· {{ m.sender }} · {{ fmtTime(m.at) }}</span></div>
              <div class="clamp">{{ m.text }}</div>
              <div class="muted">{{ m.by === "code" ? "条件" : "模型" }}：<RichText :text="m.reason" /></div>
              <div v-if="m.action">入会方式：{{ m.action }}</div>
            </div>
          </template>
          <RuleReplay v-if="form.id && dirty && !isFollow && replayDraft" :rule-id="form.id" :rule="replayDraft" :chat-id="testChat" />
        </section>

        </template>

        <section v-if="form.id && (!isFollow || ruleTab === 'firings')" class="block">
          <div class="block-head"><h3>触发记录</h3><span class="muted small">命中 {{ form.hits ?? 0 }} 次</span></div>
          <div v-for="f in firings" :key="f.id" class="firing small">
            <div class="row"><span class="muted">{{ fmtTime(f.at) }}</span><span class="badge">{{ f.judgedBy === "code" ? "条件" : f.judgedBy === "limit" ? "超额" : "模型" }}</span></div>
            <div class="f-sum" :class="{ open: openFirings.has(f.id) }">{{ f.summary }}</div>
            <button v-if="longSummary(f.summary)" type="button" class="lnk small" :aria-expanded="openFirings.has(f.id)" @click="toggleFiring(f.id)">{{ openFirings.has(f.id) ? "收起" : "展开全部" }}</button>
            <div v-if="f.reason" class="muted">判断：<RichText :text="f.reason" /></div>
            <div v-for="(x, i) in f.results" :key="i" :class="x.ok ? 'ok' : 'err'">
              {{ x.ok ? "✓" : "✗" }} {{ isFollow && x.action === "context" ? "持续跟进" : ACTION_LABEL[x.action as Action["type"]] ?? x.action }}：{{ x.detail }}
              <router-link v-if="x.runId" :to="`/runs/${x.runId}`">运行</router-link>
            </div>
          </div>
          <p v-if="!firings.length" class="muted small">还没有触发过。</p>
        </section>
      </div>
    </main>
  </div>
</template>

<style scoped src="../styles/rules.css"></style>
