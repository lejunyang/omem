import { capIn } from "../../../lib/caps";
import { state } from "../../../store";

export function canDigestSpace(space: string) {
  const me = state.me;
  // The legacy capIn fallback only checks membership, which cannot grant digestion.
  return !!me && !!space && (me.role === "owner" || !!me.spaceCaps) && capIn("sources.digest", space);
}
