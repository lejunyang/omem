/**
 * The comments overlay put into a prototype's preview page (docs/v2/loops/ui-design.md §7, served by
 * comments-preview.ts as `/pv/<id>/__omem/comments.js`). Plain browser JavaScript, no framework, no
 * library: its look lives in a Shadow DOM so the page's styles do not reach it and its own do not
 * reach the page. A small button in the corner; opened, a side list of this version's comments
 * (who, what, how far), switches for version and scene, and a mode where hovering highlights an
 * element and clicking it asks for a comment. Comments with a place get a numbered marker on their
 * element, put again when the page's route changes. From a picked element the person can also tweak
 * its styles (“调样式”: spacing, type, colors, radius, size, the spec's tokens offered) and keep the
 * set as a style patch (patches.ts); the patches of this version not yet written back are applied
 * again on the page, older ones only when asked (“再套上看看”).
 *
 * The functions here are written in TypeScript but sent as their own source (`Function.toString`,
 * the types already gone at run time), so each one stands alone: no imports, no names from outside
 * the script. The ones that decide something (the selector, finding the element again, where a lost
 * element's marker goes) take plain arguments and are tested in test/loops/uidesign/uidesign-comments.test.ts.
 */

import { tweakChoices, tweakMatch, TWEAK_PROPS } from "./tweak-overlay.ts";
import { stableClass, cssQuote, selectorFor, textStart, locate, lostPoint } from "./overlay/anchors.ts";
import { overlayMain } from "./overlay/page.ts";

export { type ElLike, stableClass, cssQuote, selectorFor, textStart, locate, lostPoint } from "./overlay/anchors.ts";
export { overlayMain } from "./overlay/page.ts";

/** The script the preview page loads: the helpers above, then the overlay started with where the host answers. */
export function overlayScript(api: string): string {
  const fns = [stableClass, cssQuote, selectorFor, textStart, locate, lostPoint, tweakChoices, tweakMatch];
  return `(function(){"use strict";\n${fns.map((f) => f.toString()).join("\n")}\n(${overlayMain.toString()})(${JSON.stringify(api)}, { selectorFor: selectorFor, locate: locate, lostPoint: lostPoint, textStart: textStart, stableClass: stableClass, tweakChoices: tweakChoices, tweakMatch: tweakMatch, props: ${JSON.stringify(TWEAK_PROPS)} });\n})();\n`;
}
