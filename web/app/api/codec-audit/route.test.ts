import { describe, expect, test } from "bun:test";

import { POST } from "./route";

function request(body: string): Request {
  return new Request("http://localhost/api/codec-audit", { method: "POST", body });
}

describe("Codec card audit request boundary", () => {
  test("rejects malformed JSON as invalid input", async () => {
    const response = await POST(request("{not json"));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid card capture" });
  });

  test("rejects invalid captures before reading coordination state", async () => {
    const response = await POST(request(JSON.stringify({ cards: [] })));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid card capture" });
  });

  test("rejects captures larger than the request limit", async () => {
    const response = await POST(request(" ".repeat(256_001)));
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: "capture too large" });
  });

  test("keeps request read failures distinct from invalid JSON", async () => {
    const unreadable = request("{}");
    await unreadable.text();
    const response = await POST(unreadable);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "card comparison unavailable" });
  });
});

test("rejects invalid scene dates, observation times, blank session IDs and empty machine aliases", async () => {
  const now = "2026-12-04T15:00:00.000Z";
  const card = {
    instance_id: "session",
    display_name: "Ada",
    task: null,
    presence: "online",
    activity: "idle",
    lifecycle: "active",
    ledger_state: "live",
    updated_at: now,
  };
  const capture = { captured_at: now, scene_generated_at: now, cards: [card] };
  for (const invalid of [
    { ...capture, scene_generated_at: "bad date" },
    { ...capture, cards: [{ ...card, updated_at: "" }] },
    { ...capture, cards: [{ ...card, instance_id: "  " }] },
    { ...capture, cards: [{ ...card, machine: "" }] },
  ]) {
    expect((await POST(request(JSON.stringify(invalid)))).status).toBe(400);
  }
});
