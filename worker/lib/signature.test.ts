import { afterEach, describe, expect, it, vi } from "vitest";

import { signBody, verifyBody } from "./signature";

afterEach(() => {
  vi.useRealTimers();
});

describe("signBody / verifyBody", () => {
  it("accepts a body signed with the same secret", async () => {
    const header = await signBody("secret", '{"hello":"world"}');
    expect(await verifyBody("secret", '{"hello":"world"}', header)).toBe(true);
  });

  it("rejects a changed body", async () => {
    const header = await signBody("secret", '{"hello":"world"}');
    expect(await verifyBody("secret", '{"hello":"moon"}', header)).toBe(false);
  });

  it("rejects another secret", async () => {
    const header = await signBody("secret", "body");
    expect(await verifyBody("other-secret", "body", header)).toBe(false);
  });

  it("rejects a missing or malformed header", async () => {
    expect(await verifyBody("secret", "body", undefined)).toBe(false);
    expect(await verifyBody("secret", "body", "nonsense")).toBe(false);
    expect(await verifyBody("secret", "body", "t=abc,v1=zz")).toBe(false);
  });

  it("rejects a signature dated more than five minutes ahead", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-19T10:06:00Z"));
    const header = await signBody("secret", "body");
    vi.setSystemTime(new Date("2026-11-19T10:00:00Z"));
    expect(await verifyBody("secret", "body", header)).toBe(false);
  });

  it("rejects a signature older than five minutes", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-19T10:00:00Z"));
    const header = await signBody("secret", "body");
    vi.setSystemTime(new Date("2026-11-19T10:06:00Z"));
    expect(await verifyBody("secret", "body", header)).toBe(false);
  });
});
