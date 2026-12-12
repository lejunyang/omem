<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import { cancelTopDialog, closeDialog, dialogs } from "./dialog";
import UiButton from "./controls/UiButton.vue";
import UiInput from "./controls/UiInput.vue";

// 画 confirmDialog / promptDialog（dialog.ts）。每个用 shared/ui 的页面放一个，放在最外层。
// 只画最上面那个；打开时焦点进输入框或确定按钮，Tab 在框里转，Esc 和点遮罩是取消，关上后焦点还回去（dialog.ts）。

const box = ref<HTMLElement | null>(null);
const top = computed(() => dialogs.stack[dialogs.stack.length - 1] ?? null);

watch(
  () => top.value?.id,
  async (id) => {
    if (id === undefined) return;
    await nextTick();
    const input = box.value?.querySelector<HTMLInputElement>("input");
    if (input) {
      input.focus();
      input.select();
    } else box.value?.querySelector<HTMLButtonElement>("button.ui-dialog-ok")?.focus();
  }
);

function ok(): void {
  const request = top.value;
  if (request) closeDialog(request.id, request.kind === "confirm" ? true : request.text);
}

function onKey(event: KeyboardEvent): void {
  if (!top.value) return;
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    cancelTopDialog();
  } else if (event.key === "Tab") {
    // 焦点留在对话框里
    const items = [...(box.value?.querySelectorAll<HTMLElement>("input, button:not(:disabled)") ?? [])];
    if (!items.length) return;
    const index = items.indexOf(document.activeElement as HTMLElement);
    const next = event.shiftKey ? (index <= 0 ? items.length - 1 : index - 1) : index === items.length - 1 ? 0 : index + 1;
    event.preventDefault();
    items[next].focus();
  }
}
</script>

<template>
  <Teleport to="body">
    <div v-if="top" class="ui-dialog-scrim" @mousedown.self="cancelTopDialog" @keydown="onKey">
      <div
        ref="box"
        class="ui-dialog"
        :role="top.kind === 'confirm' ? 'alertdialog' : 'dialog'"
        aria-modal="true"
        :aria-labelledby="`ui-dialog-${top.id}`"
        :aria-describedby="top.message ? `ui-dialog-msg-${top.id}` : undefined"
        data-testid="ui-dialog"
      >
        <h3 :id="`ui-dialog-${top.id}`">{{ top.title }}</h3>
        <p v-if="top.message" :id="`ui-dialog-msg-${top.id}`" class="ui-dialog-msg">{{ top.message }}</p>
        <UiInput v-if="top.kind === 'prompt'" v-model="top.text" :placeholder="top.placeholder" :aria-label="top.title" @enter="ok" />
        <div class="ui-dialog-acts">
          <UiButton variant="ghost" size="sm" data-testid="ui-dialog-cancel" @click="cancelTopDialog">{{ top.cancelText }}</UiButton>
          <UiButton class="ui-dialog-ok" :variant="top.danger ? 'danger-fill' : 'primary'" size="sm" data-testid="ui-dialog-ok" @click="ok">{{ top.okText }}</UiButton>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style>
.ui-dialog-scrim {
  position: fixed;
  inset: 0;
  z-index: 100;
  display: grid;
  place-items: center;
  padding: 16px;
  background: rgba(20, 20, 20, 0.28);
}
.ui-dialog {
  display: grid;
  gap: 10px;
  width: min(380px, 100%);
  padding: 16px;
  border: 1px solid var(--line);
  border-radius: 12px;
  background: var(--panel);
  box-shadow: var(--shadow-lg);
}
.ui-dialog h3 {
  font-size: 15px;
  font-weight: 650;
  overflow-wrap: anywhere;
}
.ui-dialog-msg {
  max-height: 40vh;
  overflow-y: auto;
  color: var(--ink-2);
  font-size: 13px;
  overflow-wrap: anywhere;
}
.ui-dialog-acts {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  justify-content: flex-end;
  margin-top: 4px;
}
</style>
