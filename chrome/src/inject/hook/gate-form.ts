import { formDataSummary } from "../../shared/actuator/upload-summary.ts";
/** 记录将真正提交的表单字段与按钮覆盖项，批准后原样核对，避免审的是旧值。 */
export function gateForm(form: HTMLFormElement, submitter?: HTMLButtonElement | HTMLInputElement | null) {
  const method = (submitter?.getAttribute("formmethod") ?? form.method).toUpperCase();
  const url = new URL(submitter?.getAttribute("formaction") ?? form.action, location.href).href;
  const target = submitter?.getAttribute("formtarget") ?? form.target;
  const contentType = submitter?.getAttribute("formenctype") ?? form.enctype;
  const data = new FormData(form, submitter);
  // 文件不进 fields 的内容，只按名字、大小、类型写进摘要（upload-summary.ts）；批准前后再比一次，换了文件就要重新提交。
  const summary = formDataSummary(data);
  const file = summary.files.some(f => f.size > 0);
  const fields = summary.body;
  return { method, url, contentType, target, file, fields };
}
/** 不再次派发 submit；隔离世界的原生方法不会经过 MAIN 的 form.submit 包装。 */
export function submitGateForm(form: HTMLFormElement, value: ReturnType<typeof gateForm>, submitter: HTMLButtonElement | HTMLInputElement | null, native: typeof HTMLFormElement.prototype.submit) {
  const names = ["action", "method", "enctype", "target"] as const;
  const previous = names.map(name => form.getAttribute(name));
  let hidden: HTMLInputElement | undefined;
  if (submitter?.name) { hidden = document.createElement("input"); hidden.type = "hidden"; hidden.name = submitter.name; hidden.value = submitter.value; form.append(hidden); }
  form.action = value.url; form.method = value.method; form.enctype = value.contentType; form.target = value.target;
  try { native.call(form); }
  finally { hidden?.remove(); names.forEach((name, i) => previous[i] === null ? form.removeAttribute(name) : form.setAttribute(name, previous[i]!)); }
}
