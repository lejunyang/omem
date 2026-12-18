import { pluginBackendStatus } from "./catalog.ts";
import { HttpError } from "../../../core/util.ts";
type Candidate={id:string;model?:string;source?:string;plugin?:string};
export type MemberSpend={backend:string;model:string};
export const usesMemberModels=(p:Candidate|undefined)=>!!p && !!pluginBackendStatus(p)?.memberModelSource;
export function memberSpend(p:Candidate|undefined):MemberSpend|undefined {
  if (!p || !usesMemberModels(p)) return;
  if (!p.model) throw new HttpError(400,"成员模型来源需要明确选择方案和模型");
  return {backend:p.id,model:p.model};
}
export const sameMemberSpend=(pin:MemberSpend|undefined,p:Candidate)=>!pin || (p.id===pin.backend && p.model===pin.model);
export function requireMemberSpend(pin:MemberSpend|undefined,p:Candidate) {
  if (!sameMemberSpend(pin,p)) throw new HttpError(403,"所选成员模型不可用，未改用其他模型或账号");
}
