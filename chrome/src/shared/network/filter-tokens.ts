import type { AdvancedFilterField, AdvancedFilterOperator } from "./query-parser.ts";

export function buildAdvancedFilterToken(input: {
  field: AdvancedFilterField;
  value: string;
  negative: boolean;
  operator?: AdvancedFilterOperator;
}): string {
  const value = input.value.trim();
  if (!value) {
    return "";
  }

  const operator = input.operator ?? "contains";
  const token = buildToken(input.field, operator, value);
  return input.negative ? `-${token}` : token;
}

export function getAdvancedFilterOperatorOptions(
  field: AdvancedFilterField
): Array<{ label: string; value: AdvancedFilterOperator }> {
  if (field === "keyword") {
    return [
      { label: "包含", value: "contains" },
      { label: "正则匹配", value: "regex" },
      { label: "正则不匹配", value: "not-regex" }
    ];
  }
  if (["status", "duration", "time", "size"].includes(field)) {
    return [
      { label: "包含", value: "contains" },
      { label: "等于", value: "equals" },
      { label: "大于", value: "gt" },
      { label: "大于等于", value: "gte" },
      { label: "小于", value: "lt" },
      { label: "小于等于", value: "lte" }
    ];
  }
  if (["type", "resource", "has"].includes(field)) {
    return [
      { label: "包含", value: "contains" },
      { label: "等于", value: "equals" }
    ];
  }
  return [
    { label: "包含", value: "contains" },
    { label: "等于", value: "equals" },
    { label: "正则匹配", value: "regex" },
    { label: "正则不匹配", value: "not-regex" }
  ];
}

export function appendAdvancedFilterToken(
  query: string,
  token: string,
  mode: "and" | "or"
): string {
  const currentQuery = query.trim();
  if (!token) {
    return currentQuery;
  }
  if (!currentQuery) {
    return token;
  }
  if (mode === "or") {
    return `(${currentQuery}) OR (${token})`;
  }
  return `${currentQuery} ${token}`;
}

function quoteIfNeeded(value: string): string {
  if (/[\s()]/.test(value)) {
    return `"${value.replaceAll('"', '\\"')}"`;
  }
  return value;
}

function buildToken(field: AdvancedFilterField, operator: AdvancedFilterOperator, value: string): string {
  if (field === "keyword") {
    if (operator === "regex") {
      return `keyword~${toRegexLiteral(value)}`;
    }
    if (operator === "not-regex") {
      return `keyword!~${toRegexLiteral(value)}`;
    }
    return `keyword:${quoteIfNeeded(value)}`;
  }
  if (operator === "equals") {
    return `${field}=${quoteIfNeeded(value)}`;
  }
  if (operator === "gt") {
    return `${field}>${quoteIfNeeded(value)}`;
  }
  if (operator === "gte") {
    return `${field}>=${quoteIfNeeded(value)}`;
  }
  if (operator === "lt") {
    return `${field}<${quoteIfNeeded(value)}`;
  }
  if (operator === "lte") {
    return `${field}<=${quoteIfNeeded(value)}`;
  }
  if (operator === "regex") {
    return `${field}~${toRegexLiteral(value)}`;
  }
  if (operator === "not-regex") {
    return `${field}!~${toRegexLiteral(value)}`;
  }
  return `${field}:${quoteIfNeeded(value)}`;
}

function toRegexLiteral(value: string): string {
  const trimmed = value.trim();
  return /^\/.*\/i?$/.test(trimmed) ? trimmed : `/${trimmed.replaceAll("/", "\\/")}/`;
}
