import { registerLegacyCard } from "../cards/legacy-cards.ts";
import { draftCardClick, legacyDraftAsk } from "../messages/mention-reply.ts";

// 有人找你: an open draft card from before drafts were questions is rebound to the question at start
// (cards/legacy-cards.ts). The 还是继续拟 button (`mention-reply-rest`) is not a question, now as before:
// its cards stay on their own callback (bot/actions/mentions.ts).
registerLegacyCard({
  purpose: "mention-reply",
  convert: (app, row) => legacyDraftAsk(app, row),
  click: (_row, action) => draftCardClick(action),
});
