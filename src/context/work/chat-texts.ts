import { extensions } from "../../kernel/modules/extension-points.ts";

type ChatText = {
  channel: string;
  text(row: { content: string; msg_type: string }): string;
};

declare module "../../kernel/modules/extension-points.ts" {
  interface ExtensionPoints {
    chatTexts: ChatText;
  }
}

export function chatText(channel: string): ChatText["text"] {
  const handler = extensions("chatTexts").find((entry) => entry.channel === channel);
  return (row) => handler?.text(row) ?? "";
}
