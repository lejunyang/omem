<script setup lang="ts">
import type { NetworkRecord } from "../../shared/network/network";
import { useInjectedPanelContext } from "../use-panel-context";

// 请求列表的右键菜单：复制几种格式；“加到 Mock 集”在当前的集里建这个接口和一个来自真实响应的变体，跳到 Mock 页（App 处理）。
const { contextMenu, copyActions, copyFromContextMenu } = useInjectedPanelContext();
const emit = defineEmits<{ addToMock: [record: NetworkRecord] }>();
</script>

<template>
  <div
    v-if="contextMenu.visible"
    class="context-menu"
    :style="{ left: `${contextMenu.x}px`, top: `${contextMenu.y}px` }"
    @click.stop
  >
    <button
      v-for="action in copyActions"
      :key="action.value"
      type="button"
      @click="copyFromContextMenu(action.value)"
    >
      {{ action.label }}
    </button>
    <hr />
    <button type="button" data-testid="request-add-to-mock" @click="contextMenu.record && emit('addToMock', contextMenu.record)">加到 Mock 集</button>
  </div>
</template>
