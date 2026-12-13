import { extend } from "../../../../kernel/modules/extension-points.ts";
import type {} from "../../../../kernel/channels/points.ts";
import { asLarkUser } from "../auth/lark-user.ts";
import { larkCli } from "../lark-cli.ts";
import { positionOf } from "../messages/lark-messages.ts";

extend("lark", "citationPositions", {
  channel: "lark",
  fetch: (app, userId, messageIds) => asLarkUser(app, userId, async () => {
    const value = await larkCli(["im", "+messages-mget", "--message-ids", messageIds.join(","), "--no-reactions", "--as", "user", "--format", "json"], 15_000);
    const messages = (value?.data?.messages ?? value?.data?.items ?? []) as { message_id?: string; message_position?: string | number }[];
    return messages.flatMap((message) => {
      const position = positionOf(message);
      return message.message_id && position !== null ? [{ messageId: message.message_id, position }] : [];
    });
  }),
});
