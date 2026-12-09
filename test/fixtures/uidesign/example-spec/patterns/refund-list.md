---
title: 退款列表
when: 按条件查一批退款单、批量处理
components: [数据卡片, Table, Tag, Button, Empty]
states: [空, 加载中, 出错, 超长文字, 无权限]
key: { cardGap: 16, toolbarHeight: 28, rowHeight: 48 }
---

顶部一行数据卡片（待处理、处理中、已完成），下面是筛选区和工具条，主体是表格。

- 工具条里的按钮用紧凑尺寸（见 `Button` 的覆盖）。
- 没有数据时整块换成 `Empty`，不留空表头。
- 无权限时不显示批量操作，表格照常可看。
