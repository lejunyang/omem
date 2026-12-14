import { expect, it } from "vitest";
import { shownArgv } from "../../../../src/kernel/agent/commands/command-args.ts";
import { withEntry } from "../../../../src/kernel/agent/commands/command-gate.ts";

it("an approval card shows the call itself, with what looks secret masked", () => {
  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4aWFvd2FuZyJ9.c2lnbmF0dXJlLXZhbHVl";
  expect(shownArgv([
    "--site", "cn", "api", "test", "sample.service", "UpdateOrder", "--token", "abc123", "--password=hunter2",
    "-H", "Authorization: Bearer xyz", "-H", "Accept: application/json", "SAMPLE_TOKEN=secret", "--body", '{"id":7,"token":"t","name":"小王"}',
    "https://user:pw@api.example.com/v1?sig=1&access_token=q", jwt, "Ab3dEf5gHi7jKl9mNo1pQr3sTu5vWx7yZa9b",
    "0123456789abcdef0123456789abcdef01234567",
  ])).toEqual([
    "--site", "cn", "api", "test", "sample.service", "UpdateOrder", "--token", "[REDACTED]", "--password=[REDACTED]",
    "-H", "Authorization: [REDACTED]", "-H", "Accept: application/json", "SAMPLE_TOKEN=[REDACTED]", "--body", '{"id":7,"token":"[REDACTED]","name":"小王"}',
    "https://api.example.com/v1?sig=1&access_token=%5BREDACTED%5D", "[REDACTED]", "[REDACTED]",
    // A commit id is not a key.
    "0123456789abcdef0123456789abcdef01234567",
  ]);
  expect(shownArgv(["--token"])).toEqual(["--token"]);
  expect(shownArgv(["--token", "--next"])).toEqual(["--token", "--next"]);
  expect(shownArgv(["x".repeat(700)])[0]).toHaveLength(601);
});

it("adds a remembered entry on its own line, once", () => {
  expect(withEntry("", "sample.Update")).toBe("sample.Update");
  expect(withEntry("a.Read b.Write\n", "sample.Update")).toBe("a.Read b.Write\nsample.Update");
  expect(withEntry("a.Read，sample.Update", "sample.Update")).toBeNull();
});

it("keeps a JSON argument's long ids as written (JSON.parse would round them past 2^53)", () => {
  const body = '{"BindInfo":{"VideoAwemeId":7667509165255091962,"LinkType":7}}';
  expect(shownArgv(["--body", body])).toEqual(["--body", body]);
  // With a secret field hidden the rest is printed again, and the long id still keeps its digits.
  expect(shownArgv(["--body", '{ "id": 7667509165255091962, "token": "t", "n": -9007199254740993, "f": 1.5 }'])).toEqual(
    ["--body", '{"id":7667509165255091962,"token":"[REDACTED]","n":-9007199254740993,"f":1.5}']);
});
