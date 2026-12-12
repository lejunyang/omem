/// <reference types="node" />
import { readFileSync } from "node:fs";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { expect, it } from "vitest";
import { mockContentSchema } from "./mock-set.ts";

const schema = JSON.parse(readFileSync(new URL("../../../../skills/omem/references/mock-content.schema.json", import.meta.url), "utf8"));
const validate = new AjvJsonSchemaValidator().getValidator(schema);
const empty = { interfaces: [], dimensions: [], switches: [], flows: [], scenes: [] };
const api = { id: "detail", label: "详情", match: { method: "GET", path: "/items/:id" } };
const data = (variant: object) => ({ ...empty, interfaces: [{ ...api, variants: [{ id: "one", label: "结果", ...variant }] }] });
it.each([
  [true, empty], [true, data({ body: null, from: { kind: "manual" } })], [true, data({ patch: { a: null }, delayMs: 30 })],
  [true, data({ fail: true })], [true, data({ script: "return response" })],
  [false, data({ status: 600 })], [false, data({ delayMs: -1 })], [false, data({ from: { kind: "other" } })],
  [false, { interfaces: [] }], [false, { ...empty, extra: [] }],
])("扩展与发布的 JSON Schema 对同一份内容给出 %s（%#）", (valid, input) => {
  expect(validate(input).valid).toBe(valid);
  expect(mockContentSchema.safeParse(input).success).toBe(valid);
});
