import { expect, it } from "vitest";
import { isBrowserIconRequest } from "./diagnostic-data";

it("浏览器自己拿站点图标：根路径下的 favicon.ico、类型是图片或其他；别的照记", () => {
  expect(isBrowserIconRequest("https://shop.example.test/favicon.ico", "image")).toBe(true);
  expect(isBrowserIconRequest("https://shop.example.test/favicon.ico?v=2", "other")).toBe(true);
  expect(isBrowserIconRequest("https://shop.example.test/static/favicon.ico", "image")).toBe(false);
  expect(isBrowserIconRequest("https://shop.example.test/favicon.ico", "xmlhttprequest")).toBe(false);
  expect(isBrowserIconRequest("not a url", "image")).toBe(false);
});
