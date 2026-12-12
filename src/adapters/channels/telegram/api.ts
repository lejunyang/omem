// Telegram Bot API requests (core.telegram.org/bots/api). Every call goes through `telegramApi`, so tests
// put a fake Bot API in front of it with `setTelegramFetch` instead of reaching api.telegram.org.

type Fetch = typeof fetch;
let fetcher: Fetch | null = null;

/** Tests: answer the Bot API's requests with this instead of the network; null puts the real one back. */
export function setTelegramFetch(f: Fetch | null) {
  fetcher = f;
}

export type TelegramApi = (method: string, body?: Record<string, unknown>) => Promise<any>;

/** One bot's calls: POST JSON to `/bot<token>/<method>`, the result or an error with the API's description. */
export function telegramApi(token: string): TelegramApi {
  return async (method, body = {}) => {
    const res = await (fetcher ?? fetch)(`https://api.telegram.org/bot${token}/${method}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const data = (await res.json()) as { ok: boolean; result: unknown; description?: string };
    if (!data.ok) throw new Error(`Telegram ${method}: ${data.description}`);
    return data.result;
  };
}

/** Where a message goes inside its chat: the forum topic (`message_thread_id`). */
export const topicParams = (topicId?: string) => (topicId ? { message_thread_id: Number(topicId) } : {});

/** The parts of an Update this channel reads. */
export type TgMessage = {
  message_id: number;
  chat: { id: number; type: string; is_forum?: boolean };
  from?: { id: number; first_name?: string; username?: string };
  text?: string;
  message_thread_id?: number;
  is_topic_message?: boolean;
  reply_to_message?: { message_id: number; from?: { username?: string }; text?: string };
};
export type TgCallback = { id: string; from: { id: number }; message?: TgMessage; data?: string };
export type TgUpdate = { update_id: number; message?: TgMessage; callback_query?: TgCallback };
