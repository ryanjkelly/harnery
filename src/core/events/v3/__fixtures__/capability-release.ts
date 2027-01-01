import {
  ADAPTER_CAPABILITY_PROFILES_V3,
  type AdapterSignalV3,
  type CapabilitySupportV3,
} from "../capabilities.ts";

/** What the OpenCode profile declared through 0.59.0. */
export const OPENCODE_0_59_SIGNALS = {
  post_compaction: "unsupported",
  context_usage: "unsupported",
} as const;

/** A declaration no released build has made: what a newer release would look like. */
export const OPENCODE_FUTURE_SIGNALS = { permission: "unsupported" } as const;

/** Run `work` as a build whose OpenCode profile declares these signals instead. */
export function asReleaseWithOpenCodeSignals<T>(
  signals: Partial<Record<AdapterSignalV3, CapabilitySupportV3>>,
  work: () => T,
): T {
  const current = ADAPTER_CAPABILITY_PROFILES_V3.opencode;
  ADAPTER_CAPABILITY_PROFILES_V3.opencode = {
    ...current,
    signals: { ...current.signals, ...signals },
  };
  try {
    return work();
  } finally {
    ADAPTER_CAPABILITY_PROFILES_V3.opencode = current;
  }
}
