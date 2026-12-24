/**
 * Whether an original reads as a document (Markdown, Feishu docs with their HTML blocks, web pages,
 * notes) rather than as text with line numbers (code, logs). Chats have their own view.
 */
/**
 * Whether the flat list should fetch its next page. Only the paged list loads more: the catalog tree
 * loads folder by folder and a repository gets every path at once, so scrolling them to the bottom
 * must not page through `/api/sources` (that list is not even shown, and the “加载中” row it adds
 * at the bottom moves the scroll position and triggers it again). A page that came back empty ends
 * the list even when the total says there is more (rows hidden from this viewer, or deleted meanwhile).
 */
export function shouldLoadMore(s: { paged: boolean; loading: boolean; loaded: number; total: number; exhausted?: boolean; distance: number; threshold?: number }) {
  if (!s.paged || s.loading || s.exhausted) return false;
  if (s.loaded >= s.total) return false;
  return s.distance < (s.threshold ?? 500);
}

/** The address is a path in a directory tree (`docs/x.md`, `C:/x`); an address with a scheme (a URL, `lark:…`, `conversation:…`) is one original on its own. */
export const isPath = (uri: string) => !/^[a-z][a-z\d+.-]*:/i.test(uri) || /^[a-z]:[\\/]/i.test(uri);
/** Its name in the tree: a file by its file name, the rest by title (their address says nothing to a person). */
export const treeName = (s: { uri: string; title: string }) => (isPath(s.uri) ? s.uri.split(/[\\/]/).pop()! : s.title || s.uri);

export function readsAsDocument(s: { kind: string; uri: string }) {
  return /\.(md|markdown|mdx)$/i.test(s.uri) || ["note", "web", "doc", "image", "conversation", "work"].includes(s.kind);
}
