---
title: 退款详情
when: 看一张退款单的全部信息并处理
components: [Tag, Button]
states: [加载中, 出错, 已处理, 无权限]
key: { sectionGap: 24, labelWidth: 96 }
---

上面是单号、状态和金额，下面分区列出买家信息、商品、时间轴。

- 底部固定操作栏：“同意退款”是唯一的 Primary，“拒绝”用 Danger。
- 已处理的单子隐藏操作栏，显示处理人和时间。
