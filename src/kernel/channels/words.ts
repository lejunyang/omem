/** The words of a message or a text that say something about its subject: without names called, addresses, pictures, references and the ids of messages and chats. */
export const plainWords = (s: string | undefined) => (s ?? "")
  .replace(/<at[^>]*>[^<]*<\/at>/g, " ")
  .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
  .replace(/\]\((?:src|mem|msg):[^)]*\)/g, "]")
  .replace(/\b(?:src|mem|msg):[\w-]+(?:#L\d+(?:-L?\d+)?)?/g, " ")
  .replace(/https?:\S+/g, " ")
  .replace(/@[^\s@：:，,]{1,12}/g, " ")
  .replace(/<[^>]+>/g, " ")
  .replace(/\((?:om|omt|oc|ou)_\w+\)|\b(?:om|omt|oc|ou)_\w{6,}/g, " ")
  .replace(/[ \t]+/g, " ")
  .trim();

/** Longer ones first: each is taken out where it stands. */
const EMPTY = new RegExp([
  // Asking to look, without saying at what.
  "帮忙|帮我|麻烦|辛苦|劳烦|拜托|请问|看(?:一?下|一看|看)|瞅(?:一?下|瞅)|查(?:一?下|一查|查)|跟(?:一?下|进)|问一?下|试(?:一?下|试)|排查|分析|处理|解决|确认|定位|回复|答复|回答|搞定",
  "什么|怎么样?|怎样|咋样?|为什么|为啥|如何|啥|回事|情况|问题|原因|事情|消息|信息|有没有|是不是|能不能|这个?|那个?|这边|那边|上面|上边|前面|刚才|刚刚|以上|群里|群内|话题里",
  // An answer that adds nothing.
  "收到|好的|好嘞|可以|知道了?|明白|了解|没问题|没事|不客气|稍等|等一?下|马上|谢谢|感谢|多谢|没有|不是|不用|不知道|真的|转?人工|有人|有空|大佬们?|老师们?|同学们?|各位|大家|你好|您好",
  "ok(?:ay)?|hello|hi|yes|no|done|cc|fyi|thanks?|thx|please|pls|\\[[^\\[\\]]{1,8}\\]",
  "一下|现在|已经|[看查帮请好行对是嗯哦噢啊呀哈吗呢吧嘛啦么了的地得在有我你您他它们下就都也再又先还来去给把和跟哥姐亲]",
].join("|"), "gi");

/** “收到”, “看一下这个问题”, “/duty”: an answer or a push, with nothing in it to look up. With such words taken out, nothing is left but marks and a count. */
export const saysNothing = (s: string) => plainWords(s).replace(/^\/[\p{L}\w-]+$/u, "").replace(EMPTY, "").replace(/[\p{P}\p{S}\p{M}\s]/gu, "").replace(/^\d{1,2}$/, "") === "";
