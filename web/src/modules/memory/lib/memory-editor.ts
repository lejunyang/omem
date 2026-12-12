import { ref, watch } from "vue";
import { del, patch, post, type Memory } from "../../../api";
import type { FolderSelection } from "../../../components/MemoryFolderTree.vue";
import { promptDialog } from "../../../lib/dialog";
import { toast } from "../../../store";
import type { Ref, ComputedRef } from "vue";

export function useMemoryEditor(sel: Ref<FolderSelection>, targetSpace: ComputedRef<string>, loadTags: () => Promise<void>, loadFolders: () => Promise<void>) {
  const adding = ref(false);
  const form = ref({ kind: "fact", subject: "", content: "", tags: "", folder: "" });
  const editing = ref<string | null>(null);
  const editText = ref("");
  const splitTags = (s: string) => s.split(/[,，\s]+/).map((t) => t.replace(/^#/, "").trim()).filter(Boolean);

  watch(adding, (open) => {
    if (open) form.value.folder = sel.value.space === targetSpace.value && typeof sel.value.folder === "string" ? sel.value.folder : "";
  });
  async function add() {
    if (!form.value.content.trim()) return;
    await post("/api/memories", { kind: form.value.kind, subject: form.value.subject, content: form.value.content, tags: splitTags(form.value.tags), folder: form.value.folder, space: targetSpace.value });
    form.value = { kind: "fact", subject: "", content: "", tags: "", folder: "" };
    adding.value = false;
    toast("已记住", "ok");
    void loadTags();
    void loadFolders();
  }
  function startEdit(m: Memory) {
    editing.value = m.id;
    editText.value = m.content;
  }
  async function supersede(m: Memory) {
    if (editText.value.trim() === m.content) return void (editing.value = null);
    await post(`/api/memories/${m.id}/supersede`, { content: editText.value, reason: "本人更正" });
    editing.value = null;
    toast("已更正，旧版本保留在演变记录中", "ok");
  }
  async function editTags(m: Memory) {
    const v = await promptDialog("标签", { message: "用逗号或空格分隔，留空清除。", value: (m.tags ?? []).join(" "), okText: "保存" });
    if (v === null) return;
    await patch(`/api/memories/${m.id}`, { tags: splitTags(v) });
    void loadTags();
  }
  async function retract(m: Memory) {
    const reason = await promptDialog("撤回这条记忆？", { message: m.content, value: "不再准确", placeholder: "撤回原因（可选）", okText: "撤回", danger: true });
    if (reason === null) return;
    await del(`/api/memories/${m.id}?reason=${encodeURIComponent(reason)}`);
  }

  return { adding, form, editing, editText, add, startEdit, supersede, editTags, retract };
}
