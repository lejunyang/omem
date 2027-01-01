import { recordLabel } from "../../shared/addresses/record.ts";

/** 自动生成的目录标题与正文都不展示成员、聊天的外部编号和私人联系方式。 */
export const recordText = (s: string) => recordLabel(s)
  .replace(/\b(?:[a-z]{1,3}0m[0-9a-z]{12,}|(?:ou|oc|on|om)_[\w-]+)\b|[\w.+-]+@[\w.-]+|(?:[a-z][\w+.-]*:\/\/|www\.)\S+/gi, "…");
