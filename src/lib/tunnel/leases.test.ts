import { expect, test } from "bun:test";
import { fetchLeases, leaseMatcher } from "./leases.ts";

test("only exact leases, one refresh, bounded lifetime and no stale fallback", async () => {
  let time = 1_000;
  let calls = 0;
  const allowed = leaseMatcher(
    async () => {
      if (++calls > 1) throw new Error("offline");
      return [
        { ip: "203.0.113.4", expiresAt: 3_000 },
        { ip: "2001:db8::1", expiresAt: 100_000 },
      ];
    },
    () => time,
  );
  expect(await allowed("")).toBe(false);
  expect(await allowed("203.0.113.4, 203.0.113.5")).toBe(false);
  expect(calls).toBe(0);
  expect(
    await Promise.all(["203.0.113.4", "203.0.113.5", "2001:0db8::1", "2001:db8::2"].map(allowed)),
  ).toEqual([true, false, true, false]);
  expect(calls).toBe(1);
  time = 3_000;
  expect(await allowed("203.0.113.4")).toBe(false);
  time = 61_000;
  expect(await allowed("2001:db8::1")).toBe(false);
  expect(await allowed("2001:db8::1")).toBe(false);
  expect(calls).toBe(2);
});

test("bad entries reject the entire list and never allow ranges", async () => {
  const valid = { ip: "203.0.113.4", expiresAt: 100_000 };
  for (const invalid of [
    null,
    { ...valid, ip: "203.0.113.4/24" },
    { ...valid, expiresAt: "100000" },
  ]) {
    const allowed = leaseMatcher(
      async () => [valid, invalid],
      () => 1,
    );
    expect(await allowed(valid.ip)).toBe(false);
  }
});

test("child output requires a successful command", async () => {
  const cmd = (code: string) => JSON.stringify([process.execPath, "-e", code]);
  expect(await fetchLeases(cmd('console.log("[]")'))).toEqual([]);
  await expect(fetchLeases(cmd('console.log("[]");process.exit(1)'))).rejects.toThrow();
});
