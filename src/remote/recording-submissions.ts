import type { BrowserRecordedStep } from "./browser-steps.ts";

export type Submission = { submitStep: number; sourceStep: number; redundantSteps: number[] };
const SUBMIT_MS = 1000;

function inForm(step: BrowserRecordedStep, form: BrowserRecordedStep) {
  const target = step.action?.locator?.css || step.action?.selector;
  const container = form.action?.locator?.css || form.action?.selector;
  if (!target || !container) return false;
  if (target.startsWith(container + " > ")) return true;
  // cssPath stops at an ancestor ID, so a control's path may start at the form.
  const last = container.split(" > ").at(-1)!;
  return last.includes("#") && target.startsWith(last + " > ");
}

/** Link duplicate submit notifications to the recorded action that actually submits the form. */
export function recordingSubmissions(steps: BrowserRecordedStep[]): Submission[] {
  const previous = new Map<string, BrowserRecordedStep[]>();
  const links: Submission[] = [];
  for (const step of steps) {
    if (step.kind !== "action") continue;
    const page = JSON.stringify([step.page_id, step.frame_id]);
    const recent = previous.get(page) ?? [];
    const a = step.action;
    if (a?.kind === "submit") {
      const trigger = recent.at(-1);
      const near = (s: BrowserRecordedStep) => step.at_ms != null && s.at_ms != null && step.at_ms >= s.at_ms && step.at_ms - s.at_ms <= SUBMIT_MS;
      const submits = (s: BrowserRecordedStep) => s.action?.kind === "enter" || s.action?.kind === "click" &&
        (s.action.type === "submit" || s.action.tag === "button" && !s.action.type);
      if (trigger && near(trigger) && submits(trigger) && inForm(trigger, step)) {
        const enter = recent.at(-2);
        // Enter can cause the browser's default button click before submit.
        const implicitClick = trigger.action?.kind === "click" && enter?.action?.kind === "enter" && near(enter) && inForm(enter, step);
        links.push({ submitStep: step.id, sourceStep: implicitClick ? enter.id : trigger.id,
          redundantSteps: implicitClick ? [trigger.id] : [] });
      }
      previous.delete(page);
    } else {
      previous.set(page, [...recent.slice(-1), step]);
    }
  }
  return links;
}
