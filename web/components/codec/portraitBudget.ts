// Measure once after a change in load. Ignore startup and isolated long frames.
// Keep the cheaper rendering until the wall shrinks substantially, so improved
// frame times don't immediately turn the expensive layers back on.
export function portraitBudget(apply: (light: boolean) => void) {
  let sampled = 0;
  let reducedAt = Infinity;
  let frame: number | undefined;

  return (count: number) => {
    if (count === sampled) return;
    if (frame !== undefined) cancelAnimationFrame(frame);
    sampled = count;
    if (count === 0 || count <= reducedAt / 2) reducedAt = Infinity;
    if (count > 16 || reducedAt !== Infinity) {
      apply(true);
      return;
    }
    apply(false);
    if (!count || typeof requestAnimationFrame === "undefined") return;
    let start: number | undefined;
    let last = 0;
    let slow = 0;
    let samples = 0;
    function measure(now: number) {
      start ??= now;
      if (now - start > 600 && last) {
        samples++;
        if (now - last > 50) slow++;
        if (samples >= 24 || (samples >= 5 && now - start > 2600)) {
          if (slow > samples / 2) {
            reducedAt = count;
            apply(true);
          }
          return;
        }
      }
      last = now;
      frame = requestAnimationFrame(measure);
    }
    frame = requestAnimationFrame(measure);
  };
}
