import { capIn, featureOn } from "../../../lib/caps.js";

/** A bulk decision needs permission for every metric, including those outside the selected space. */
export function editableMetric(m: { source: string; spaceId: string }) {
  return featureOn("metrics") && m.source !== "omem" && capIn("metrics.view", m.spaceId) && capIn("metrics.edit", m.spaceId);
}
