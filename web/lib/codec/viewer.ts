import type { CodecScene } from "./contracts";

/** Only the standalone viewer build defines this constant. */
declare const __CODEC_VIEWER__: boolean;
export const standaloneViewer = typeof __CODEC_VIEWER__ !== "undefined" && __CODEC_VIEWER__;

export interface CodecViewerFeed {
  streamUrl: string;
  snapshotUrl: string;
  onAccessDenied: () => void;
  decode: (data: unknown) => CodecScene;
}

// A versioned asset directory may differ from the address of the viewer.
export const viewerAssets = standaloneViewer ? new URL(".", document.baseURI).href : "";
