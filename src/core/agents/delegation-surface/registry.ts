import { t3CodeDelegationSurface } from "./surfaces/t3-code.ts";
import type {
  DelegatedSessionEvidence,
  DelegationKeyObservation,
  DelegationSurface,
} from "./types.ts";

/** Registered delegation surfaces (ADR 0268). Order does not matter: keys are surface-tagged. */
export const DELEGATION_SURFACES: readonly DelegationSurface[] = [t3CodeDelegationSurface];

/** The surface whose delegate tool this is, or undefined. Never throws. */
export function delegationSurfaceForTool(
  toolName: string | undefined,
): DelegationSurface | undefined {
  try {
    return DELEGATION_SURFACES.find((surface) => surface.isDelegateTool(toolName));
  } catch {
    return undefined;
  }
}

/** The parent-side key from a finished delegate tool call, or undefined. Never throws. */
export function delegationKeyFromToolResult(
  toolName: string | undefined,
  toolResponse: unknown,
): DelegationKeyObservation | undefined {
  const surface = delegationSurfaceForTool(toolName);
  if (!surface) return undefined;
  try {
    const key = surface.childKeyFromResult(toolResponse);
    return key ? { surface: surface.id, key } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The child-side key this session can show. Exactly one surface may claim the
 * session; two would be ambiguous, so neither counts.
 */
export function delegationKeyFromSession(
  session: DelegatedSessionEvidence,
): DelegationKeyObservation | undefined {
  const found: DelegationKeyObservation[] = [];
  for (const surface of DELEGATION_SURFACES) {
    try {
      const key = surface.childKeyFromSession(session);
      if (key) found.push({ surface: surface.id, key });
    } catch {
      /* a broken surface links nothing */
    }
  }
  return found.length === 1 ? found[0] : undefined;
}

/** The native session a client says is waiting on this one, or undefined. Never throws. */
export function waitingParentSession(nativeSessionId: string): string | undefined {
  for (const surface of DELEGATION_SURFACES) {
    try {
      const parent = surface.waitingParentSession(nativeSessionId);
      if (parent) return parent;
    } catch {
      /* a broken surface names nobody */
    }
  }
  return undefined;
}
