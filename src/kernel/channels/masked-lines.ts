/**
 * Taking messages out of a chat's text without moving a line: a withdrawn message (channels/lark/messages/
 * recall-material.ts) or one deleted on purpose (context/erasure/) becomes `placeholder`, and so does the preview of it
 * in the lines replying to it. `replies`: the bodies of those replies, by message id. The lines are changed in place;
 * `changed` has every line touched, `withdrawn` those of the messages themselves (from 1).
 */
export function maskMessageLines(lines: string[], gone: ReadonlySet<string>, replies: ReadonlyMap<string, string>, placeholder: string) {
  const changed: number[] = [], withdrawn = new Set<number>();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i], mid = /\(([\w-]+)\)$/.exec(line)?.[1];
    if (!mid) continue;
    let next: string;
    if (gone.has(mid)) { next = `${placeholder} (${mid})`; withdrawn.add(i + 1); }
    else if (replies.has(mid) && line.includes(" ↩ 回复 ")) {
      // The last captured rendering of a reply can belong to another member. Its body is
      // only a delimiter witness; copy the suffix from THIS source, never from another
      // person's structured row. A quoted string can itself contain '」: '.
      const links = /((?: → src:[\w-]+)*) \([\w-]+\)$/.exec(line)?.[1] ?? "";
      const body = replies.get(mid)!.replace(/\r?\n/g, " ⏎ ");
      const suffix = `」: ${body}${links} (${mid})`;
      const cut = line.endsWith(suffix) ? line.length - suffix.length : line.lastIndexOf("」: ");
      const start = line.indexOf(" ↩ 回复 ");
      if (cut < start) continue; // Not a preview made by the formatter.
      next = line.slice(0, start) + ` ↩ 回复「${placeholder}` + line.slice(cut);
    } else continue;
    if (next !== line) { lines[i] = next; changed.push(i + 1); }
  }
  return { changed, withdrawn };
}
