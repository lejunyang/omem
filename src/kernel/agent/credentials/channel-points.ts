import type { App } from "../../../core/app.ts";
import type { Ask } from "../../asks/asks.ts";
import { extensions } from "../../modules/extension-points.ts";
import type { Thread } from "../session/threads.ts";

/**
 * Where a credential question (credential-confirm.ts) also reaches its holder: the group the run's conversation
 * is in. The question itself, its answer and the audit stay in the kernel; the web answers it without this.
 * With the channel's module off there is none: the question offers no way into the group and nothing is posted there.
 */
export type CredentialConfirmChannel = {
  /** Whether the question offers its holder the way into the source group (its 进入群聊). */
  offersChat(thread: Thread | null): boolean;
  /** The holder's card in the source group too, only when they are already in it. */
  remindInGroup(app: App, ask: Ask, thread: Thread, runId: string): Promise<void>;
};

declare module "../../modules/extension-points.ts" {
  interface ExtensionPoints {
    credentialConfirm: CredentialConfirmChannel;
  }
}

export const credentialConfirmChannel = (): CredentialConfirmChannel | undefined => extensions("credentialConfirm")[0];
