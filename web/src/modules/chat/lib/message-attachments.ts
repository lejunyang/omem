import { nextTick, ref } from "vue";
import { api, authUrl } from "../../../api";
import { openImages } from "../../../lib/image-preview";
import { toast } from "../../../store";
import type { Ref } from "vue";

/** A file pasted, dropped or picked into the box (src/kernel/agent/run/attachments.ts); the text refers to it as [label]. */
export type Attachment = { name: string; filename: string; kind: "image" | "file"; label: string; size: number };

export function useMessageAttachments(input: Ref<HTMLTextAreaElement | undefined>, text: Ref<string>) {
  // ---- attachments: paste, drop or pick files; each shows above the box and is referenced in the text as [图片1] / [文件1]
  const attachments = ref<Attachment[]>([]);
  /** The entry of 进化 the next message of a new conversation carries (接着改); dropped with its chip. */
  const evolution = ref<{ evolution: string; evolutionVersion?: string } | null>(null);
  const uploading = ref(0);
  const picker = ref<HTMLInputElement>();
  const dragging = ref(false);
  const fileUrl = (name: string) => authUrl(`/api/files/${name}`);
  /** A sent picture opens in the page's preview with the message's other pictures. */
  function showSent(list: Attachment[], a: Attachment) {
    const imgs = list.filter((x) => x.kind === "image");
    openImages(imgs.map((x) => ({ url: fileUrl(x.name), caption: `[${x.label}] ${x.filename}` })), imgs.indexOf(a));
  }
  /** Put text where the cursor is (or was, before a chip was clicked), and keep the cursor after it. */
  function insertAtCursor(snippet: string) {
    const el = input.value;
    const at = el ? el.selectionStart : text.value.length;
    const end = el ? el.selectionEnd : at;
    const before = text.value.slice(0, at), after = text.value.slice(end);
    const pad = before && !/\s$/.test(before) ? " " : "";
    text.value = `${before}${pad}${snippet}${after && !/^\s/.test(after) ? " " : ""}${after}`;
    void nextTick(() => {
      const pos = before.length + pad.length + snippet.length + 1;
      el?.focus();
      el?.setSelectionRange(pos, pos);
    });
  }
  function nextLabel(kind: Attachment["kind"]) {
    const word = kind === "image" ? "图片" : "文件";
    const used = attachments.value.filter((a) => a.kind === kind).map((a) => Number(a.label.slice(word.length)) || 0);
    return `${word}${Math.max(0, ...used) + 1}`;
  }
  async function addFiles(files: File[]) {
    if (!files.length) return;
    uploading.value += files.length;
    try {
      const form = new FormData();
      for (const f of files) form.append("file", f, f.name || (f.type.startsWith("image/") ? `粘贴的图片.${f.type.slice(6).replace("jpeg", "jpg")}` : "粘贴的文件"));
      const r = await api<{ files: Omit<Attachment, "label">[] }>("/api/ask/attachments", { method: "POST", body: form });
      const labels: string[] = [];
      for (const f of r.files) {
        const a = { ...f, label: nextLabel(f.kind) };
        attachments.value.push(a);
        labels.push(`[${a.label}]`);
      }
      insertAtCursor(labels.join(" "));
    } catch (e) {
      toast((e as Error).message, "error");
    } finally {
      uploading.value -= files.length;
    }
  }
  function onPaste(e: ClipboardEvent) {
    const files = Array.from(e.clipboardData?.files ?? []);
    if (!files.length) return;
    e.preventDefault();
    void addFiles(files);
  }
  function onDrop(e: DragEvent) {
    dragging.value = false;
    const files = Array.from(e.dataTransfer?.files ?? []);
    if (files.length) void addFiles(files);
  }
  function onPick(e: Event) {
    const el = e.target as HTMLInputElement;
    void addFiles(Array.from(el.files ?? []));
    el.value = "";
  }
  function removeAttachment(a: Attachment) {
    attachments.value = attachments.value.filter((x) => x !== a);
    text.value = text.value.split(`[${a.label}]`).join("").replace(/ {2,}/g, " ");
  }
  const sizeText = (n: number) => (n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

  return {
    attachments, evolution, uploading, picker, dragging, fileUrl, showSent, insertAtCursor, onPaste, onDrop, onPick,
    removeAttachment, sizeText,
  };
}
