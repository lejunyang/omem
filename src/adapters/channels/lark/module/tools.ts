import type { ModuleManifest } from "../../../../kernel/modules/manifest.ts";

export const tools = {
  toolGroups: [
    { id: "lark-msg", capability: "owner", label: "飞书消息、卡片与建群", doc: "lark", tools: ["lark_send", "lark_react", "meeting_suggest", "lark_card", "request_command_approval", "lark_send_file", "lark_message_file", "lark_chat_history", "lark_chat_create", "lark_chat_manage"] },
    { id: "lark-docs", capability: "connector.use", label: "以运行用户身份读写飞书文档", doc: "lark", tools: ["lark_doc_fetch", "lark_doc_create", "lark_doc_update", "lark_doc_move", "lark_doc_copy", "lark_doc_authorize"] },
    { id: "lark-owner", capability: "owner", label: "以本人身份读写飞书的表格、多维表格、任务，拉人进群", doc: "lark", tools: ["lark_read", "lark_write", "lark_invite"] },
    { id: "lark-capture", capability: "owner", label: "飞书采集设置", doc: "lark", tools: ["list_lark_chats", "set_chat_watch", "set_lark_backfill", "set_lark_capture_policy", "my_capture", "set_lark_subscription", "propose_knowledge_mapping", "submit_playbook", "listen_triage"] },
  ],
} satisfies Partial<ModuleManifest>;
