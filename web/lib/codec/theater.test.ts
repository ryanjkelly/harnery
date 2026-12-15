import { expect, test } from "bun:test";
import { createCodecReplayPhases } from "./replay-scene";
import { theaterCaption, theaterGrid } from "./theater";

test("Theater fits the live roster, balances rows, and allows a large roster to scroll", () => {
  expect(theaterGrid(10, 1500, 860)).toEqual({ columns: 5, rows: 2 });
  expect(theaterGrid(6, 1500, 860)).toEqual({ columns: 3, rows: 2 });
  expect(theaterGrid(1, 1500, 860)).toEqual({ columns: 1, rows: 1 });
  expect(theaterGrid(8, 360, 700)).toEqual({ columns: 2, rows: 4 });
  for (const width of [288, 360, 500, 960, 1340, 1900, 2800]) {
    for (let count = 1; count <= 52; count++) {
      const { columns, rows } = theaterGrid(count, width, 768);
      expect(columns * rows).toBeGreaterThanOrEqual(count);
      expect((rows - 1) * columns).toBeLessThan(count);
      expect(columns).toBe(Math.ceil(count / rows));
    }
  }
});

test("Theater never carries an open operation over to idle, offline, blocked or finished cards", () => {
  const p = createCodecReplayPhases()[0]!.scene.panels[0]!;
  p.activity.value = "working";
  p.lifecycle.value = "active";
  p.presence.value = "online";
  p.operation = {
    ...p.activity,
    value: { category: "build", state: "active", label: "Build", intent: "Build the app" },
  };
  expect(theaterCaption(p)).toBe("Build the app");
  p.activity.value = "idle";
  expect(theaterCaption(p)).toBe(p.identity.task?.value);
  p.activity.value = "working";
  p.presence.value = "offline";
  expect(theaterCaption(p)).toBe(p.identity.task?.value);
  p.presence.value = "online";
  p.lifecycle.value = "blocked";
  expect(theaterCaption(p)).toBe(p.identity.task?.value);
  p.lifecycle.value = "done";
  expect(theaterCaption(p)).toBe(p.identity.task?.value);
});
