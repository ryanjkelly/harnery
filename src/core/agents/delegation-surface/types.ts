import type { Adapter } from "../../adapter.ts";

/**
 * A delegation surface is a client that starts worker sessions through a
 * delegate tool of its own (ADR 0268). Harnery cannot see inside that client,
 * so a surface names the one opaque identifier both sides can observe: the
 * parent reads it from the delegate tool's result, the child reads it from
 * its own environment, or from the client's record of its native session when
 * the environment cannot name it. Equal keys link the two sessions; nothing else does.
 *
 * Surfaces return only the opaque key. Task text, prompts and summaries in
 * the same tool result are never read past the key field and never recorded.
 */
export interface DelegationSurface {
  /** Stable id recorded with each key so keys from different clients never meet. */
  id: string;
  /** Whether `toolName` is this client's delegate tool. */
  isDelegateTool(toolName: string | undefined): boolean;
  /** The child key in the delegate tool's result, or undefined when absent or malformed. */
  childKeyFromResult(toolResponse: unknown): string | undefined;
  /**
   * The key of a session that is a delegated child, from its environment or,
   * for an adapter whose environment names no session, from its native id.
   */
  childKeyFromSession(session: DelegatedSessionEvidence): string | undefined;
  /**
   * The native session the client says is waiting on this one. It survives a
   * parent whose process the client closed, when no ledger link does. It only
   * extends how long that parent is shown and kept, and never grants a claim.
   */
  waitingParentSession(nativeSessionId: string): string | undefined;
}

/** What a starting session can show a surface about itself. */
export interface DelegatedSessionEvidence {
  env: Readonly<Record<string, string | undefined>>;
  adapter: Adapter | null;
  /** The adapter's own session id, never a hashed ledger id. */
  nativeSessionId?: string;
  /** Overrides the read of T3 Code's store that finds an OpenCode session's thread. */
  openCodeThread?: (sessionId: string) => string | undefined;
}

/** A key observed on one side, tagged with the surface that produced it. */
export interface DelegationKeyObservation {
  surface: string;
  key: string;
}
