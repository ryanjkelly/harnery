import { expect, test } from "bun:test";
import { join } from "node:path";
import { neutralArtMatches } from "./neutral-art";
import { neutralDrawing } from "./neutral-motion";
import { defaultPacksDir, listPacks } from "./packs";

test("the bundled idle artwork has calibrated breathing, with eyelid artwork only on clear eyes", () => {
  const roster = listPacks(defaultPacksDir(), defaultPacksDir());
  expect(roster.length).toBe(52);
  let withEyelids = 0;
  const phases = new Set<number>();
  for (const { pack_id, pack_version } of roster) {
    const art = neutralDrawing(pack_id)!;
    expect(art.silhouette).toMatch(/^M.+[zZ]$/);
    expect(art.breath).toBeGreaterThan(4000);
    phases.add(art.phase);
    if (art.eyes) {
      withEyelids++;
      expect(art.eyes.length).toBe(2);
      for (const [lid, lash, skin] of art.eyes) {
        expect(lid).toMatch(/^M.+[zZ]$/);
        expect(lash).toStartWith("M");
        expect(skin).toMatch(/^#[a-f0-9]{6}$/i);
      }
    }
    expect(art.version).toBe(pack_version);
  }
  expect(phases.size).toBe(52);
  expect(withEyelids).toBe(44);
});
test("an override with the same identifier cannot inherit another face's eyes", () => {
  const portrait = (id: string) => join(defaultPacksDir(), id, "neutral.webp");
  expect(neutralArtMatches(portrait("m04-d"), portrait("f07-g"))).toBe(false);
  expect(neutralArtMatches(portrait("m04-d"), portrait("m04-d"))).toBe(true);
  expect(neutralDrawing("custom")).toBeUndefined();
});
