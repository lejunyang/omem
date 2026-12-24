---
layout: home

hero:
  name: omem
  text: 全面的个人助理
  tagline: 适合工作场景和复杂的个人事务。聊天、文档、会议和代码收在一处，回答带出处，约定记得住，事情盯到办完，编码也能交给它。
  actions:
    - theme: brand
      text: 安装与第一次使用
      link: /guide/getting-started
    - theme: alt
      text: 能帮你做什么
      link: /guide/what-is-omem
    - theme: alt
      text: GitHub
      link: https://github.com/lejunyang/omem

features:
  - title: 问得清
    details: "· 一次提问同时查聊天、文档、会议和代码<br>· 结论能点回原文那一行<br>· 哪份文档过时会指出来"
    link: /features/ask
    linkText: 问答
  - title: 记得住
    details: "· 说一句“记住”或“改成…”就生效<br>· 改过的约定保留前后版本<br>· Wiki 自动写、跟着材料更新"
    link: /features/memory
    linkText: 记忆与 Wiki
  - title: 盯得住
    details: "· 承诺和待办自动记下<br>· 大事建成工作线，一屏看现状<br>· 按流程阶段推进，拿到依据才过关"
    link: /features/work-lines
    linkText: 工作线与事项
  - title: 挡消息
    details: "· 有人找你时先查好背景和草稿<br>· 按你指定的问题盯群<br>· 会议里点到你就即时查资料"
    link: /features/lark
    linkText: 消息与会议
  - title: 做得出
    details: "· 编码交给常驻机器，电脑可以合上<br>· 多个角色独立评审后再给你<br>· 界面设计稿和走查在同一处"
    link: /features/coding
    linkText: 编码与评审
  - title: 随你改
    details: "· 一句话定规则<br>· 操作一遍录成技能<br>· 插件接外部平台，AI 可以换"
    link: /settings/
    linkText: 设置参考
---

<div class="tour">

<div class="tour-item">
  <div class="tour-text">
    <p class="tour-kicker">查资料</p>
    <h2>一个问题，同时对上文档、群聊和代码</h2>
    <p>“退款金额怎么算”这种问题，答案常常一半在需求文档里，一半在群里后来的改口和代码里。</p>
    <ul>
      <li><strong>三处一起查</strong>：结果互相印证，过时的文档会标出来</li>
      <li><strong>出处点得开</strong>：原话或代码行在右侧高亮</li>
      <li><strong>能分享给同事</strong>：只读链接只露出被引用的几行，随时撤销</li>
    </ul>
    <p><a href="./features/ask">问答 →</a> · <a href="./features/sources">材料与空间 →</a></p>
  </div>
  <Shot src="ask-citations" />
</div>

<div class="tour-item">
  <div class="tour-text">
    <p class="tour-kicker">跟进事情</p>
    <h2>从随口一句话，一直跟到办完</h2>
    <p>打开 omem 先看到本月在推进的几件事，每件一张卡。</p>
    <ul>
      <li><strong>现状一眼看清</strong>：截至今天到哪了，最近改了什么，下一步是什么</li>
      <li><strong>自动推进</strong>：群里拍板或代码推上去，核实后进入下一阶段</li>
      <li><strong>每天一张卡</strong>：待办和要你决定的事集中处理</li>
    </ul>
    <p><a href="./features/work-lines">工作线 →</a> · <a href="./features/items">事项与流程 →</a></p>
  </div>
  <Shot src="work-overview" />
</div>

<div class="tour-item">
  <div class="tour-text">
    <p class="tour-kicker">消息和会议</p>
    <h2>在你平时工作的地方帮忙</h2>
    <p>接上飞书后，它只读收进你能看到的消息和文档，用机器人身份在群里和私聊里和你说话。</p>
    <ul>
      <li><strong>有人找你</strong>：你没顾上看时，先查背景、拟好回复，再提醒你</li>
      <li><strong>会议旁听</strong>：有人点你的名就查资料，会后跟进落到你的事</li>
      <li><strong>点按钮就行</strong>：选项、表单、方案对比都在卡片里完成</li>
    </ul>
    <p><a href="./features/lark">飞书 →</a> · <a href="./features/lark-groups">群里的协作 →</a> · <a href="./features/lark-meetings">会议 →</a></p>
  </div>
  <Shot src="meeting-rule-confirmation" />
</div>

<div class="tour-item">
  <div class="tour-text">
    <p class="tour-kicker">编码</p>
    <h2>交办一次，评审通过了再来看</h2>
    <p>任务交给常驻机器上的 omem，它在单独的工作区和分支里做，改一项提交一项。</p>
    <ul>
      <li><strong>动手前先看影响</strong>：大改动先给你一份方案，你点头再做</li>
      <li><strong>多个角色评审</strong>：谁提的问题谁验收，改坏了自动回退</li>
      <li><strong>从需求跳到代码</strong>：浏览器里直接打开 VS Code 或预览页面</li>
    </ul>
    <p><a href="./features/coding">云端编码 →</a> · <a href="./features/review">交办与评审 →</a></p>
  </div>
  <Shot src="review-overview" />
</div>

<div class="tour-item">
  <div class="tour-text">
    <p class="tour-kicker">沉淀知识</p>
    <h2>资料会过时，它盯着改</h2>
    <p>Wiki 按你关心的问题组织，记忆记着每一次改口。</p>
    <ul>
      <li><strong>写完先核对</strong>：材料变了再巡检更新</li>
      <li><strong>新旧都能答</strong>：“之前怎么定的”和“现在是什么”</li>
      <li><strong>每晚复盘</strong>：抽查写过的内容，看记忆和技能有没有帮上忙</li>
    </ul>
    <p><a href="./features/wiki">Wiki →</a> · <a href="./features/memory">记忆 →</a> · <a href="./features/learning">学习与进步 →</a></p>
  </div>
  <Shot src="wiki-citations" />
</div>

<div class="tour-item">
  <div class="tour-text">
    <p class="tour-kicker">按自己的方式用</p>
    <h2>定规则、录操作、装插件</h2>
    <p>默认行为不合适时，可以一层层改。</p>
    <ul>
      <li><strong>一句话定规则</strong>：“这个群里有报错就先查一下”</li>
      <li><strong>做一遍就学会</strong>：网页或桌面操作录成可复用的技能</li>
      <li><strong>接新东西</strong>：插件提供页面、工具和外部平台</li>
    </ul>
    <p><a href="./settings/">设置参考 →</a> · <a href="./features/plugin-dev">开发插件 →</a></p>
  </div>
  <Shot src="rules" />
</div>

</div>
