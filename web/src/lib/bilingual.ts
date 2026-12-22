/** Follow the document language, including when mounted in an English host. */
export function bilingual(zh: string, en: string) {
  return typeof document !== "undefined" && /^en\b/i.test(document.documentElement?.lang ?? "") ? en : zh;
}
