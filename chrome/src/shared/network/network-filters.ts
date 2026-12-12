import { recordMatches, type NetworkRecord } from "./network";
import {
  type StatusFilter, type TypeFilter, TYPE_FILTERS, type QueryCondition, type QueryOperator, type QueryExpression, type QueryValidationResult, parseAdvancedQuery,
  matchesRegexLiteral, parseSizeValue,
} from "./query-parser.ts";

export { type StatusFilter, type TypeFilter, TYPE_FILTERS, STATUS_FILTERS, type AdvancedFilterField, type AdvancedFilterOperator, type QueryValidationResult } from "./query-parser.ts";
export { buildAdvancedFilterToken, getAdvancedFilterOperatorOptions, appendAdvancedFilterToken } from "./filter-tokens.ts";

export function matchesType(record: NetworkRecord, type: TypeFilter): boolean {
  if (type === "all") {
    return true;
  }

  if (type === "other") {
    return !TYPE_FILTERS.some((filterItem) => {
      if (filterItem.value === "all" || filterItem.value === "other") {
        return false;
      }
      return matchesType(record, filterItem.value);
    });
  }

  return record.resourceType === type || record.resourceType.includes(type);
}

export function matchesStatus(record: NetworkRecord, statusFilter: StatusFilter): boolean {
  if (statusFilter === "all") {
    return true;
  }

  if (statusFilter === "failed") {
    return record.status === null || record.status === 0;
  }

  if (record.status === null) {
    return false;
  }

  const lower = Number(statusFilter[0]) * 100;
  return record.status >= lower && record.status < lower + 100;
}

export function matchesAdvancedQuery(record: NetworkRecord, query: string): boolean {
  const parsedQuery = parseAdvancedQuery(query);
  if (parsedQuery.errors.length) {
    return false;
  }
  if (!parsedQuery.expression) {
    return true;
  }

  return matchesExpression(record, parsedQuery.expression);
}

export function validateAdvancedQuery(query: string): QueryValidationResult {
  const parsedQuery = parseAdvancedQuery(query);
  return {
    valid: parsedQuery.errors.length === 0,
    errors: parsedQuery.errors
  };
}

function matchesExpression(record: NetworkRecord, expression: QueryExpression): boolean {
  if (expression.type === "condition") {
    const matched = matchesQueryCondition(record, expression.condition);
    return expression.condition.negative ? !matched : matched;
  }

  if (expression.type === "and") {
    return expression.children.every((child) => matchesExpression(record, child));
  }

  return expression.children.some((child) => matchesExpression(record, child));
}

function matchesQueryCondition(record: NetworkRecord, condition: QueryCondition): boolean {
  if (condition.field === "keyword") {
    if (condition.operator === ":" || condition.operator === "=") {
      return recordMatches(record, condition.value);
    }
    return matchesTextQuery(formatSearchableRecord(record), condition.operator, condition.value);
  }

  const field = condition.field;
  const value = condition.value;
  if (!value) {
    return false;
  }

  switch (field) {
    case "method":
      return matchesTextQuery(record.method, condition.operator, value);
    case "status":
      if (condition.operator !== ":") {
        return matchesNumberQuery(record.status, condition.operator, value, "status");
      }
      return matchesStatusQuery(record, value);
    case "duration":
    case "time":
      return matchesNumberQuery(record.duration, condition.operator, value, "duration");
    case "size":
      return matchesNumberQuery(record.size, condition.operator, value, "size");
    case "type":
    case "resource":
      if (condition.operator === "=") {
        return record.resourceType.toLowerCase() === value.toLowerCase();
      }
      return matchesResourceQuery(record, value);
    case "domain":
    case "host":
      return matchesTextQuery(hostname(record.url), condition.operator, value);
    case "url":
      return matchesTextQuery(record.url, condition.operator, value);
    case "name":
      return matchesTextQuery(record.name, condition.operator, value);
    case "mime":
      return matchesTextQuery(record.mimeType, condition.operator, value);
    case "payload":
    case "request":
      return matchesTextQuery(record.requestBody, condition.operator, value);
    case "response":
      return matchesTextQuery(record.responseBody, condition.operator, value);
    case "header":
    case "headers":
      return matchesTextQuery(formatHeaders(record), condition.operator, value);
    case "has":
      if (condition.operator === "=") {
        return matchesHasQuery(record, value);
      }
      return matchesHasQuery(record, value);
    default:
      return false;
  }
}

function matchesStatusQuery(record: NetworkRecord, value: string): boolean {
  if (value.toLowerCase() === "failed") {
    return matchesStatus(record, "failed");
  }
  if (/^[2-5]xx$/i.test(value)) {
    return matchesStatus(record, value.toLowerCase() as StatusFilter);
  }

  return record.status?.toString() === value;
}

function matchesNumberQuery(
  source: number | null,
  operator: QueryOperator,
  rawValue: string,
  field: "duration" | "size" | "status"
): boolean {
  if (source === null) {
    return false;
  }

  const target = field === "size" ? parseSizeValue(rawValue) : Number(rawValue);
  if (!Number.isFinite(target)) {
    return false;
  }

  switch (operator) {
    case ">":
      return source > target;
    case ">=":
      return source >= target;
    case "<":
      return source < target;
    case "<=":
      return source <= target;
    case "=":
    case ":":
      return source === target;
    default:
      return false;
  }
}

function matchesResourceQuery(record: NetworkRecord, value: string): boolean {
  const normalizedValue = value.toLowerCase();
  if (TYPE_FILTERS.some((filterItem) => filterItem.value === normalizedValue)) {
    return matchesType(record, normalizedValue as TypeFilter);
  }

  return includesIgnoreCase(record.resourceType, normalizedValue);
}

function matchesHasQuery(record: NetworkRecord, value: string): boolean {
  switch (value.toLowerCase()) {
    case "payload":
    case "request":
      return Boolean(record.requestBody);
    case "response":
      return Boolean(record.responseBody);
    case "query":
      return record.queryParams.length > 0;
    case "form":
      return record.postParams.length > 0;
    case "headers":
      return record.requestHeaders.length > 0 || record.responseHeaders.length > 0;
    case "request-headers":
      return record.requestHeaders.length > 0;
    case "response-headers":
      return record.responseHeaders.length > 0;
    default:
      return false;
  }
}

function includesIgnoreCase(source: string, target: string): boolean {
  return source.toLowerCase().includes(target.toLowerCase());
}

function equalsIgnoreCase(source: string, target: string): boolean {
  return source.toLowerCase() === target.toLowerCase();
}

function matchesTextQuery(source: string, operator: QueryOperator, value: string): boolean {
  if (operator === "=") {
    return equalsIgnoreCase(source, value);
  }
  if (operator === "~" || operator === "!~") {
    const matched = matchesRegexLiteral(source, value);
    return operator === "~" ? matched : !matched;
  }
  return includesIgnoreCase(source, value);
}

function hostname(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

function formatHeaders(record: NetworkRecord): string {
  return [...record.requestHeaders, ...record.responseHeaders]
    .map((header) => `${header.name}: ${header.value}`)
    .join("\n");
}

function formatSearchableRecord(record: NetworkRecord): string {
  return [
    record.name,
    record.url,
    record.method,
    record.status?.toString() ?? "",
    record.resourceType,
    record.mimeType,
    record.requestBody,
    record.responseBody,
    formatHeaders(record)
  ].join("\n");
}
