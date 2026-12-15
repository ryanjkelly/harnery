import { neutralA } from "./neutral-a";
import { neutralB } from "./neutral-b";
import { neutralC } from "./neutral-c";
import { neutralD } from "./neutral-d";

type Eye = readonly [lid: string, lash: string, skin: string];
interface Drawing {
  version: string;
  silhouette: string;
  eyes?: readonly [Eye, Eye];
}
const drawings: Readonly<Record<string, Drawing>> = {
  ...neutralA,
  ...neutralB,
  ...neutralC,
  ...neutralD,
};

// The server has already matched the image bytes. A host can upgrade other
// expressions in a pack without changing the neutral artwork.
export function neutralDrawing(id: string) {
  const drawing = Object.hasOwn(drawings, id) ? drawings[id] : undefined;
  if (!drawing) return;
  const seed = Number(id.slice(1, 3));
  return {
    ...drawing,
    breath: 4200 + ((seed * 293) % 1550),
    tilt: 12800 + ((seed * 863) % 5100),
    phase: -(seed * 1709) % 13100,
  };
}
