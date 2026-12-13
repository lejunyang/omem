import type { CardActionHandler } from "./shared.ts";
import { actionHandlers as ask } from "./ask.ts";
import { actionHandlers as rulesActions } from "./rules-actions.ts";
import { actionHandlers as rulesCards } from "./rules-cards.ts";
import { actionHandlers as rulesContext } from "./rules-context.ts";
import { actionHandlers as commands } from "./commands.ts";
import { actionHandlers as sessions } from "./sessions.ts";
import { actionHandlers as intakeChats } from "./intake-chats.ts";
import { actionHandlers as intakeMeetings } from "./intake-meetings.ts";
import { actionHandlers as chat } from "./chat.ts";
import { actionHandlers as situations } from "./situations.ts";
import { actionHandlers as mentions } from "./mentions.ts";
import { actionHandlers as supervise } from "./supervise.ts";
import { actionHandlers as context } from "./context.ts";
import { actionHandlers as kernel } from "./kernel.ts";
import { actionHandlers as doubao } from "./doubao.ts";

export const purposeHandlers = new Map<string, CardActionHandler>([
  ...Object.entries(ask),
  ...Object.entries(rulesActions),
  ...Object.entries(rulesCards),
  ...Object.entries(rulesContext),
  ...Object.entries(commands),
  ...Object.entries(sessions),
  ...Object.entries(intakeChats),
  ...Object.entries(intakeMeetings),
  ...Object.entries(chat),
  ...Object.entries(situations),
  ...Object.entries(mentions),
  ...Object.entries(supervise),
  ...Object.entries(context),
  ...Object.entries(kernel),
  ...Object.entries(doubao),
]);

export { handleContextAction as fallbackAction } from "./context.ts";
