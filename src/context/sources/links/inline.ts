/** The links a delegated read can check, including bare source, memory and message references. */
export const INLINE_REF = /\[[^\]\n]*\]\(((?:src|mem|msg):[\w-]+(?:#L\d+(?:-L?\d+)?)?)\)|(?<![\w/:.#-])((?:src|mem|msg):[\w-]{6,}(?:#L\d+(?:-L?\d+)?)?)/g;

// A sticky match never searches beyond the prefix for the next reference.
const at = new RegExp(INLINE_REF.source, "y");

/** When clipping before a permission check, never leave a label without its target. */
export function inlinePrefix(text: string, limit: number, keepWhole: boolean): string {
  if (text.length <= limit) return text;
  if (keepWhole) {
    let inLabel = false;
    for (let i = 0; i < limit; i++) {
      // Open brackets before the same closing bracket all test the same target.
      if (text[i] === "]" || text[i] === "\n") inLabel = false;
      if (text[i] === "[") {
        if (inLabel) continue;
        inLabel = true;
      } else if (text[i] !== "s" && text[i] !== "m") continue;
      at.lastIndex = i;
      if (!at.test(text)) continue;
      if (at.lastIndex > limit) return text.slice(0, i);
      if (text[i] === "[") inLabel = false;
      i = at.lastIndex - 1;
    }
  }
  return text.slice(0, limit);
}
