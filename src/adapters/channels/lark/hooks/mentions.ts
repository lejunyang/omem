import { registerLegacyCard } from "../cards/legacy-cards.ts";
import { draftCardClick, legacyDraftAsk, legacyRestAsk, restCardClick } from "../messages/mention-reply.ts";

// 有人找你: open cards from before drafts and 还是继续拟 were questions are rebound to the question at
// start (cards/legacy-cards.ts). One that cannot be restored stays on its own callback (bot/actions/mentions.ts).
registerLegacyCard({
  purpose: "mention-reply",
  convert: (app, row) => legacyDraftAsk(app, row),
  click: (_row, action) => draftCardClick(action),
});
registerLegacyCard({
  purpose: "mention-reply-rest",
  convert: (app, row) => legacyRestAsk(app, row),
  click: () => restCardClick(),
});
