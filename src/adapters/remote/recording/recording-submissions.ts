/** 扩展分段前和宿主生成草稿时共用。只依赖录制里判定同一表单所需的字段。 */
type SubmissionStep = {
  id: number; at_ms?: number; kind: string; page_id?: string; frame_id?: string;
  action?: { kind?: string; type?: string; tag?: string; selector?: string; locator?: { css?: string } };
};

export type Submission = { submitStep: number; sourceStep: number };
const SUBMIT_MS = 1000;

function inForm(step: SubmissionStep, form: SubmissionStep) {
  const target = step.action?.locator?.css || step.action?.selector;
  const container = form.action?.locator?.css || form.action?.selector;
  if (!target || !container) return false;
  if (target.startsWith(container + " > ")) return true;
  // cssPath stops at an ancestor ID, so a control's path may start at the form.
  const last = container.split(" > ").at(-1)!;
  return last.includes("#") && target.startsWith(last + " > ");
}

/** Link duplicate submit notifications to the recorded action that actually submits the form. */
export function recordingSubmissions(steps: SubmissionStep[]): Submission[] {
  const previous = new Map<string, SubmissionStep>();
  const links: Submission[] = [];
  for (const step of steps) {
    if (step.kind !== "action") continue;
    const page = JSON.stringify([step.page_id, step.frame_id]);
    const a = step.action;
    if (a?.kind === "submit") {
      const trigger = previous.get(page);
      const near = (s: SubmissionStep) => step.at_ms != null && s.at_ms != null && step.at_ms >= s.at_ms && step.at_ms - s.at_ms <= SUBMIT_MS;
      const submits = (s: SubmissionStep) => s.action?.kind === "enter" || s.action?.kind === "click" &&
        (s.action.type === "submit" || s.action.tag === "button" && !s.action.type);
      if (trigger && near(trigger) && submits(trigger) && inForm(trigger, step)) {
        links.push({ submitStep: step.id, sourceStep: trigger.id });
      }
      previous.delete(page);
    } else {
      previous.set(page, step);
    }
  }
  return links;
}
