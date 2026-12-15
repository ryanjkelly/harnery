import { expect, test } from "bun:test";
import { createCodecReplayPhases } from "./replay-scene";
import { theaterCaption, theaterCaptions, theaterGrid } from "./theater";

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
  const primary = p.identity.task!.value;
  expect(theaterCaptions(p)).toEqual({ primary, detail: "Build the app" });
  p.activity.value = "idle";
  expect(theaterCaptions(p)).toEqual({ primary });
  p.activity.value = "working";
  p.presence.value = "offline";
  expect(theaterCaptions(p)).toEqual({ primary });
  p.presence.value = "online";
  p.lifecycle.value = "blocked";
  expect(theaterCaptions(p)).toEqual({ primary });
  p.lifecycle.value = "done";
  expect(theaterCaptions(p)).toEqual({ primary });
});

test("Theater keeps a remote assignment through generic command changes", () => {
  const p = createCodecReplayPhases()[0]!.scene.panels[0]!;
  p.machine = "studio";
  delete p.semantic;
  p.identity.task!.value = "Publish release notes";
  const op = p.operation!.value;
  for (const label of ["Running a command", "Researching", "Testing"]) {
    op.label = label;
    expect(theaterCaption(p)).toBe("Publish release notes");
    expect(theaterCaptions(p).detail).toBe(label);
  }
  delete p.identity.task;
  expect(theaterCaptions(p)).toEqual({ primary: "Testing" });
  op.label = "Working";
  expect(theaterCaption(p)).toBeUndefined();
});

test("Theater favors the actual action, labels AI fallback and ignores stale and repeated context", () => {
  const p = createCodecReplayPhases()[0]!.scene.panels.find((panel) => panel.semantic?.summary)!;
  const op = p.operation!.value;
  const summary = p.semantic!.summary!.value;
  op.label = "Running a command";
  expect(theaterCaptions(p).detail).toBe(`AI · ${summary}`);
  expect(theaterCaptions(p, summary).detail).toBe("Running a command");
  p.semantic!.summary!.value = p.identity.task!.value;
  expect(theaterCaptions(p).detail).toBe("Running a command");
  p.semantic!.summary!.value = summary;
  op.intent = "Check the client build";
  expect(theaterCaptions(p).detail).toBe(op.intent);
  op.intent = `  ${p.identity.task!.value.toUpperCase()}.  `;
  expect(theaterCaptions(p).detail).toBeUndefined();
  delete op.intent;
  op.label = "Reviewing an image";
  expect(theaterCaptions(p).detail).toBe(op.label);
  op.label = "Running a command";
  p.semantic!.state = "stale";
  expect(theaterCaptions(p).detail).toBe(op.label);
  p.semantic!.state = "current";
  p.semantic!.reader_outcome = "invalid";
  expect(theaterCaptions(p).detail).toBe(op.label);
});

test("Theater distinguishes a previous focus from live work and skips a shortened assignment", () => {
  const p = createCodecReplayPhases()[0]!.scene.panels[0]!;
  delete p.operation;
  delete p.semantic;
  p.identity.task!.value = "Update the charts for a new release";
  p.focus_bubble = { ...p.activity, value: { basis: "event-backed", text: "Update the charts" } };
  expect(theaterCaptions(p).detail).toBeUndefined();
  p.focus_bubble.value.text = "Read source files";
  expect(theaterCaptions(p).detail).toBe("Recent · Read source files");
  p.focus_bubble.value.basis = "inferred";
  expect(theaterCaptions(p).detail).toBeUndefined();
  delete p.identity.task;
  expect(theaterCaption(p)).toBeUndefined();
});
