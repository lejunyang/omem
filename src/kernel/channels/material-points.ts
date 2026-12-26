import type { App } from "../../core/app.ts";
import { extensions } from "../modules/extension-points.ts";

/**
 * What a channel does for material that plugins look at (docs/v2/context/capture-privacy.md 第 5 节): it keeps
 * messages of its own beside a chat's text, and can read one again by its id.
 */
/** What the message on this line says in this copy. The files sent with it are not given there. */
export type LineCover = { line: number; text: string };
export type ChannelMaterials = {
  /** The channel's prefix in addresses: `lark:oc_…`. */
  channel: string;
  /**
   * The copy `to` has the messages of `from` on the same lines (`from` may be `to` itself): said as in `covers` where
   * one is given, as in `from` elsewhere. `lines`: only these, else all. A file no plugin looked at (it is no material
   * of that space's) is not given there; a picture is, it cannot be looked at.
   */
  mirror(app: App, from: string, to: string, covers: LineCover[], lines?: number[]): unknown;
  /** The messages of this copy that do not say what they said when they came, or are given without their files. */
  covered(app: App, source: string): string[] | Promise<string[]>;
  /**
   * Reads something again, as whoever it was collected for, and has it come in as new things do: messages of a chat
   * (`target`: the chat) by their ids, or one material by its address. `gone`: no longer there to read. `asThem`: by
   * their own login, which is how it came; else by the bot, which heard it.
   */
  reread(app: App, what: { userId: string | null; spaceId: string; kind: string; target: string; messages: string[]; /** Rules and “有人找你” have not had these messages either. */ unheard: boolean; asThem: boolean }): Promise<{ gone: string[] }>;
  /** Messages here of their copy of a chat, judged by their own sentences (kernel/identity/capture/judge.ts): `out`, those they would not have kept. */
  judgeAgain(app: App, what: { userId: string; chat: string; messages: string[] }): Promise<{ out: string[] }>;
  /**
   * `part` of a chat is to go where its copy `live`, at the same address, goes on being collected. When all of it comes
   * before that one (the message where they meet may be in both): the address of a past month there and the marks that
   * go with it, its lines as they are. `overlap` when it does not; null when this is not for the channel to say.
   */
  past(app: App, part: string, live: string): { uri: string; meta: Record<string, unknown> } | "overlap" | null | Promise<{ uri: string; meta: Record<string, unknown> } | "overlap" | null>;
};
declare module "../modules/extension-points.ts" {
  interface ExtensionPoints { channelMaterials: ChannelMaterials }
}
export const channelMaterialsOf = (uri: string): ChannelMaterials | undefined => extensions("channelMaterials").find((c) => uri.startsWith(`${c.channel}:`));
