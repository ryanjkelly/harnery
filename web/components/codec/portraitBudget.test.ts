import { expect, test } from "bun:test";
import { portraitBudget } from "./portraitBudget";

test("crowded walls skip the full layers, slow walls adapt and a smaller wall can recover", () => {
  const raf = globalThis.requestAnimationFrame;
  const cancel = globalThis.cancelAnimationFrame;
  let next: FrameRequestCallback | undefined;
  let now = 0;
  let light = false;
  try {
    globalThis.requestAnimationFrame = (fn) => {
      next = fn;
      return 1;
    };
    globalThis.cancelAnimationFrame = () => {
      next = undefined;
    };
    const frames = (step: number, count: number) => {
      for (let i = 0; i < count && next; i++) {
        const fn = next;
        next = undefined;
        now += step;
        fn(now);
      }
    };
    const update = portraitBudget((value) => {
      light = value;
    });
    update(52);
    expect(light).toBe(true);
    expect(next).toBeUndefined();
    update(12);
    frames(16, 42);
    frames(150, 1);
    frames(16, 40);
    expect(light).toBe(false);
    expect(next).toBeUndefined();
    update(13);
    frames(110, 30);
    expect(light).toBe(true);
    update(12);
    expect(light).toBe(true);
    update(6);
    expect(light).toBe(false);
    expect(next).toBeDefined();
    update(0);
    expect(next).toBeUndefined();
  } finally {
    globalThis.requestAnimationFrame = raf;
    globalThis.cancelAnimationFrame = cancel;
  }
});
