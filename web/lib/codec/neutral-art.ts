import fs from "node:fs";
import path from "node:path";
import { defaultPacksDir, resolvePackAsset } from "./packs";

// Pack versions are immutable, just like the portrait route. A host can override
// a built-in id and version. Only a byte-identical copy may use our eye marks.
const known = new Map<string, boolean>();
export function neutralArtMatches(file: string, original: string) {
  if (path.resolve(file) === path.resolve(original)) return true;
  return (
    fs.statSync(file).size === fs.statSync(original).size &&
    fs.readFileSync(file).equals(fs.readFileSync(original))
  );
}

export function hasNeutralArt(id: string, version: string): boolean {
  if (!/^[fm]\d\d-[a-z]{1,2}$/.test(id)) return false;
  const key = JSON.stringify([id, version]);
  const cached = known.get(key);
  if (cached !== undefined) return cached;
  let matches = false;
  try {
    const original = path.join(defaultPacksDir(), id, "neutral.webp");
    const asset = resolvePackAsset(id, "neutral");
    matches =
      !!asset && asset.packVersion === version && neutralArtMatches(asset.filePath, original);
  } catch {
    // The original artwork is optional in installations with private packs.
  }
  if (known.size > 128) known.clear();
  known.set(key, matches);
  return matches;
}
