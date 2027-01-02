import { describe, expect, it } from "vitest";
import { matchQuery, terms, termCounter } from "../../../src/context/search/tokenize.ts";

describe("terms", () => {
  it("splits CJK into overlapping bigrams", () => {
    expect(terms("预算上限")).toEqual(["预算", "算上", "上限"]);
  });
  it("keeps a single CJK char", () => {
    expect(terms("猫")).toEqual(["猫"]);
  });
  it("splits identifiers into parts and keeps the whole", () => {
    expect(terms("parseVueFile")).toEqual(["parsevuefile", "parse", "vue", "file"]);
    expect(terms("snake_case_name")).toEqual(["snakecasename", "snake", "case", "name"]);
  });
  it("mixes scripts", () => {
    expect(terms("用 RRF 融合")).toEqual(["用", "rrf", "融合"]);
  });
});

describe("matchQuery", () => {
  it("drops question stop-bigrams but keeps content", () => {
    const q = matchQuery("预算是什么时候改的")!;
    expect(q).toContain('"预算"');
    expect(q).not.toContain('"什么"');
  });
  it("returns null for punctuation only", () => {
    expect(matchQuery("？？")).toBeNull();
  });
});

it("counts the terms of a query in a text as making all of the text's terms does", () => {
  const bits = ["接口", "超时", "重", "试", "退款规则", "get", "User", "Info", "HTTP2", "order", "_", "$", "42", "v3", " ", "，", "\n", "ß", "ΑΣ", "カタ", "한국"];
  let seed = 7;
  const any = (n: number) => { seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648; return seed % n; };
  const made = (most: number) => Array.from({ length: 1 + any(most) }, () => bits[any(bits.length)]).join("");
  for (let i = 0; i < 3000; i++) {
    const query = made(5), text = made(14), among = new Set(terms(query));
    expect([query, text, termCounter(among)(text)]).toEqual([query, text, terms(text).filter((t) => among.has(t)).length]);
  }
});
