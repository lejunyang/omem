import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authFetch, setAuthFetchForTests } from "../../../src/kernel/identity/connections/providers.ts";

const failure = (code: string, message = "") => Object.assign(new TypeError("fetch failed"), { cause: { code, message } });
const tlsReset = () => failure("ECONNRESET", "Client network socket disconnected before secure TLS connection was established");
const hangUp = () => failure("ECONNRESET", "socket hang up");

/** Answer the first `failures.length` calls with those errors, then 200. */
function flaky(failures: (() => Error)[]) {
  let calls = 0;
  setAuthFetchForTests((async () => {
    const fail = failures[calls++];
    if (fail) throw fail();
    return new Response("ok");
  }) as typeof fetch);
  return () => calls;
}
async function settled<T>(p: Promise<T>) {
  const done = p.then((value) => ({ value }), (error: Error) => ({ error }));
  await vi.runAllTimersAsync();
  return done as Promise<{ value?: T; error?: Error }>;
}

describe("authFetch: calls to a platform over an unsteady link", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); setAuthFetchForTests(null); });

  it("sends a write again when the TLS handshake was reset: nothing had left this machine", async () => {
    const calls = flaky([tlsReset, tlsReset]);
    const r = await settled(authFetch("https://api.example.test/repos/acme/app/issues", { method: "POST", body: "{}" }));
    expect(r.value?.status).toBe(200);
    expect(calls()).toBe(3);
  });

  it("does not repeat a write whose connection broke midway", async () => {
    const calls = flaky([hangUp]);
    const r = await settled(authFetch("https://api.example.test/repos/acme/app/issues", { method: "POST", body: "{}" }));
    expect(r.error?.message).toMatch(/^连不上 api\.example\.test（ECONNRESET socket hang up）/);
    expect(calls()).toBe(1);
  });

  it("repeats a read whose connection broke midway", async () => {
    const calls = flaky([hangUp]);
    const r = await settled(authFetch("https://api.example.test/repos/acme/app/actions/runs"));
    expect(r.value?.status).toBe(200);
    expect(calls()).toBe(2);
  });

  it("gives up after two more tries and says which host and why", async () => {
    const calls = flaky([tlsReset, tlsReset, tlsReset, tlsReset]);
    const r = await settled(authFetch("https://logs.example.test/job/1"));
    expect(r.error?.message).toMatch(/^连不上 logs\.example\.test（ECONNRESET Client network socket disconnected/);
    expect(calls()).toBe(3);
  });

  it("leaves a caller's own timeout alone", async () => {
    const calls = flaky([hangUp, hangUp]);
    const signal = AbortSignal.abort();
    const r = await settled(authFetch("https://api.example.test/user", { signal }));
    expect(r.error).toBeInstanceOf(TypeError);
    expect(calls()).toBe(1);
  });
});
