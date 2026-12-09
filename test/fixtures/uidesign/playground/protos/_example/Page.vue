<script setup lang="ts">
// A prototype page: data written in, one state per address parameter (?state=empty|loading|error|long).
import { pageState } from "../../src/use-state.js";

const states = ["list", "empty", "loading", "error", "long"] as const;
const state = pageState(states, "list");

const rows = [
  { id: "1001", item: "示例商城 · 保温杯", amount: "¥89.00", status: "审核中" },
  { id: "1002", item: "示例商城 · 帆布包", amount: "¥129.00", status: "已退款" },
];
const longRows = [{ id: "1003", item: "示例商城 · 一个名字非常非常长、要看会不会撑破表格的商品（限量款，含赠品和说明书）", amount: "¥1,299.00", status: "审核中" }];
</script>

<template>
  <main class="page">
    <h1>退款记录</h1>
    <el-skeleton v-if="state === 'loading'" :rows="4" animated />
    <el-result v-else-if="state === 'error'" icon="error" title="没加载出来" sub-title="网络不太好，稍后再试">
      <template #extra><el-button type="primary">重试</el-button></template>
    </el-result>
    <el-empty v-else-if="state === 'empty'" description="还没有退款记录" />
    <el-table v-else :data="state === 'long' ? longRows : rows">
      <el-table-column prop="id" label="订单" width="100" />
      <el-table-column prop="item" label="商品" show-overflow-tooltip />
      <el-table-column prop="amount" label="金额" width="120" />
      <el-table-column prop="status" label="状态" width="100" />
    </el-table>
  </main>
</template>

<style scoped>
.page {
  max-width: 960px;
  margin: 0 auto;
  padding: 24px;
}
</style>
