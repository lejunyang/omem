<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { parseJsonView } from "../../shared/json-viewer";
import UiButton from "../../shared/ui/controls/UiButton.vue";
import UiTabs from "../../shared/ui/controls/UiTabs.vue";
import type { DetailTab } from "../panel-types";
import JsonTreeView from "./JsonTreeView.vue";
import {
  formatDate,
  formatDuration,
  formatSize,
  formatStatus,
  headerRows,
  responseText,
  sourceLocation,
  timingRows
} from "../formatters";
import { useInjectedPanelContext } from "../use-panel-context";

const { activeDetailTab, detailTabs, openSourceLocation, selectedRecord } = useInjectedPanelContext();
const showPayloadJson = ref(false);
const showResponseJson = ref(true);

const payloadJson = computed(() => parseJsonView(selectedRecord.value?.requestBody ?? ""));
const responseBodyText = computed(() => (selectedRecord.value ? responseText(selectedRecord.value) : ""));
const responseJson = computed(() => parseJsonView(responseBodyText.value));

// 响应体可能晚于选中事件到达。只记用户是否切到了原文，能否显示树由解析结果决定。
watch(
  () => selectedRecord.value?.id,
  () => {
    showPayloadJson.value = false;
    showResponseJson.value = true;
  }
);
</script>

<template>
  <aside class="detail">
    <div v-if="!selectedRecord" class="detail-empty">点一条请求看详情</div>
    <template v-else>
      <h2 class="detail-title">{{ selectedRecord.method }} {{ selectedRecord.url }}</h2>

      <UiTabs
        class="detail-tabs"
        :model-value="activeDetailTab"
        :tabs="detailTabs.map((tab) => ({ value: tab.value, label: tab.label, testid: `detail-tab-${tab.value}` }))"
        aria-label="请求详情"
        @change="(value) => (activeDetailTab = value as DetailTab)"
      />

      <section v-if="activeDetailTab === 'headers'" class="section">
        <h3 class="section-title">概览</h3>
        <table class="kv-table">
          <tbody>
            <tr><td>地址</td><td>{{ selectedRecord.url }}</td></tr>
            <tr><td>方法</td><td>{{ selectedRecord.method }}</td></tr>
            <tr><td>状态</td><td>{{ formatStatus(selectedRecord) }}</td></tr>
            <tr><td>类型</td><td>{{ selectedRecord.resourceType }}</td></tr>
            <tr><td>MIME</td><td>{{ selectedRecord.mimeType || "-" }}</td></tr>
            <tr><td>大小</td><td>{{ formatSize(selectedRecord.size) }}</td></tr>
            <tr><td>耗时</td><td>{{ formatDuration(selectedRecord.duration) }}</td></tr>
            <tr><td>开始于</td><td>{{ formatDate(selectedRecord.startedAt) }}</td></tr>
          </tbody>
        </table>
      </section>

      <section v-if="activeDetailTab === 'headers'" class="section">
        <h3 class="section-title">请求头</h3>
        <pre v-if="!selectedRecord.requestHeaders.length" class="code">（空）</pre>
        <table v-else class="kv-table">
          <tbody>
            <tr v-for="[name, value] in headerRows(selectedRecord.requestHeaders)" :key="name">
              <td>{{ name }}</td>
              <td>{{ value }}</td>
            </tr>
          </tbody>
        </table>
      </section>

      <section v-if="activeDetailTab === 'headers'" class="section">
        <h3 class="section-title">响应头</h3>
        <pre v-if="!selectedRecord.responseHeaders.length" class="code">（空）</pre>
        <table v-else class="kv-table">
          <tbody>
            <tr v-for="[name, value] in headerRows(selectedRecord.responseHeaders)" :key="name">
              <td>{{ name }}</td>
              <td>{{ value }}</td>
            </tr>
          </tbody>
        </table>
      </section>

      <section v-if="activeDetailTab === 'payload'" class="section">
        <div class="section-heading">
          <h3 class="section-title">请求体</h3>
          <UiButton
            v-if="payloadJson.ok && payloadJson.node"
            size="xs"
            data-testid="payload-json-toggle"
            @click="showPayloadJson = !showPayloadJson"
          >
            {{ showPayloadJson ? "看原文" : "按 JSON 展开" }}
          </UiButton>
        </div>
        <JsonTreeView
          v-if="showPayloadJson && payloadJson.node"
          :node="payloadJson.node"
          class="json-tree"
          data-testid="payload-json-tree"
        />
        <pre v-else class="code">{{ selectedRecord.requestBody || "（空）" }}</pre>
      </section>

      <section v-if="activeDetailTab === 'response'" class="section">
        <div class="section-heading">
          <h3 class="section-title">响应体</h3>
          <UiButton
            v-if="responseJson.ok && responseJson.node"
            size="xs"
            data-testid="response-json-toggle"
            @click="showResponseJson = !showResponseJson"
          >
            {{ showResponseJson ? "看原文" : "按 JSON 展开" }}
          </UiButton>
        </div>
        <JsonTreeView
          v-if="showResponseJson && responseJson.node"
          :key="selectedRecord.id"
          :node="responseJson.node"
          class="json-tree"
          data-testid="response-json-tree"
        />
        <pre v-else class="code">{{ responseBodyText }}</pre>
      </section>

      <section v-if="activeDetailTab === 'timing'" class="section">
        <h3 class="section-title">耗时</h3>
        <table class="kv-table">
          <tbody>
            <tr v-for="[name, value] in timingRows(selectedRecord)" :key="name">
              <td>{{ name }}</td>
              <td>{{ value }}</td>
            </tr>
          </tbody>
        </table>
      </section>

      <section v-if="activeDetailTab === 'initiator'" class="section">
        <h3 class="section-title">发起位置</h3>
        <pre v-if="!selectedRecord.initiator" class="code">这条请求没有记下调用栈：面板打开以后发出的请求才有。</pre>
        <template v-else>
          <table class="kv-table">
            <tbody>
              <tr><td>方式</td><td>{{ selectedRecord.initiator.type }}</td></tr>
              <tr>
                <td>位置</td>
                <td>
                  <button
                    class="link-button"
                    type="button"
                    @click="openSourceLocation(selectedRecord.initiator.url, selectedRecord.initiator.lineNumber)"
                  >
                    {{ sourceLocation(selectedRecord.initiator.url, selectedRecord.initiator.lineNumber, selectedRecord.initiator.columnNumber) }}
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
          <h3 class="section-title">调用栈</h3>
          <pre v-if="!selectedRecord.initiator.stack.length" class="code">（空）</pre>
          <table v-else class="kv-table">
            <tbody>
              <tr v-for="(frame, index) in selectedRecord.initiator.stack" :key="`${frame.url}-${index}`">
                <td>{{ frame.functionName }}</td>
                <td>
                  <button class="link-button" type="button" @click="openSourceLocation(frame.url, frame.lineNumber)">
                    {{ sourceLocation(frame.url, frame.lineNumber, frame.columnNumber) }}
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
        </template>
      </section>
    </template>
  </aside>
</template>
