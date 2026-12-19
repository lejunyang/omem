<script setup lang="ts">
import { computed } from "vue";
import DOMPurify from "dompurify";
import { marked } from "marked";
import type { ConversationMessage } from "../../shared/omem-client.ts";

const props = defineProps<{ message: ConversationMessage }>();

/** 问题后面可能跟着几万字诊断、截图引用和 DOM 记录，保留原文供展开核对。 */
const question = computed(() => {
  const text = props.message.text;
  const at = text.search(/\n\n(?:## 网页诊断|---\n\n## 引用的记录|!\[[^\n]*?\]\(omem-file:)/);
  return at < 0 ? { text } : { text: text.slice(0, at), material: text.slice(at + 2) };
});

/** 网页材料也会出现在助手的回答里。只允许排版和显式网页链接，不加载图片或远程资源。 */
const answer = computed(() => {
  const html = marked.parse(props.message.text, { async: false, breaks: true });
  const fragment = DOMPurify.sanitize(html, {
    RETURN_DOM_FRAGMENT: true,
    ALLOWED_TAGS: ["p", "br", "hr", "em", "strong", "del", "code", "pre", "blockquote", "ol", "ul", "li",
      "h1", "h2", "h3", "h4", "h5", "h6", "table", "thead", "tbody", "tr", "th", "td", "a"],
    ALLOWED_ATTR: ["href"], ALLOW_DATA_ATTR: false, ALLOW_ARIA_ATTR: false
  });
  for (const link of fragment.querySelectorAll("a")) {
    if (!/^https?:\/\//i.test(link.getAttribute("href") ?? "")) link.replaceWith(...link.childNodes);
    else { link.target = "_blank"; link.rel = "noreferrer noopener"; }
  }
  const container = document.createElement("div");
  container.append(fragment);
  return container.innerHTML;
});
</script>

<template>
  <article v-if="message.role === 'user'" class="thread-user" data-testid="conversation-user">
    <div>{{ question.text }}</div>
    <details v-if="question.material">
      <summary>随问题发送的材料</summary>
      <pre>{{ question.material }}</pre>
    </details>
  </article>
  <article v-else class="thread-answer" data-testid="conversation-assistant">
    <b>{{ message.meta?.interim ? "助手进展" : "omem" }}</b>
    <div class="thread-markdown" v-html="answer" />
  </article>
</template>

<style>
.thread-user,
.thread-answer {
  min-width: 0;
  max-width: 100%;
  line-height: 1.65;
  overflow-wrap: anywhere;
}
.thread-user {
  align-self: flex-end;
  max-width: 92%;
  padding: 8px 12px;
  border-radius: 12px 12px 3px 12px;
  background: var(--accent-soft);
  white-space: pre-wrap;
}
.thread-user summary {
  margin-top: 4px;
  color: var(--muted);
  font-size: 12px;
  cursor: pointer;
}
.thread-answer > b {
  color: var(--muted);
  font-size: 12px;
}
.thread-markdown :is(p, pre, ol, ul, blockquote, table) {
  margin: 5px 0 9px;
}
.thread-markdown :is(h1, h2, h3, h4, h5, h6) {
  margin: 12px 0 4px;
  font-size: 14px;
}
.thread-markdown :is(ul, ol) { padding-left: 1.5em; }
.thread-markdown blockquote {
  border-left: 3px solid var(--line-strong);
  padding-left: 8px;
  color: var(--ink-2);
}
.thread-markdown code,
.thread-user pre {
  font: 12px/1.6 var(--mono);
}
.thread-user pre,
.thread-markdown pre {
  max-height: 45vh;
  margin: 6px 0;
  padding: 8px;
  overflow: auto;
  white-space: pre-wrap;
  border-radius: 6px;
  background: var(--sunken);
}
.thread-markdown :not(pre) > code {
  padding: 1px 4px;
  border-radius: 4px;
  background: var(--sunken);
}
.thread-markdown table {
  display: block;
  overflow-x: auto;
  border-collapse: collapse;
}
.thread-markdown :is(th, td) {
  min-width: 65px;
  padding: 4px 6px;
  border: 1px solid var(--line);
  text-align: left;
}
</style>
