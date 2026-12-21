import type { EventAdapterIdV3 } from "./adapter-id.ts";
import {
  type AdapterSignalV3,
  adapterSignalSupportV3,
  type CapabilitySupportV3,
} from "./capabilities.ts";
import type { EventPayloadV3, EventV3 } from "./contract.ts";
import { isDelegationLinkEventV3 } from "./delegation-link-event.ts";

export interface CapabilityDeliveryV3 {
  signal: AdapterSignalV3;
  expected_count: number;
  observed_count: number;
}

export type CapabilityDriftPayloadV3 = EventPayloadV3<"health.capability_drift">;

/**
 * Compare measurable adapter promises against one completed generation.
 *
 * Conditional and unsupported promises never drift: absence is allowed by
 * their contract. Native and derived promises report only when a concrete
 * opportunity existed, keeping a quiet generation from manufacturing health
 * failures.
 */
export function capabilityDriftPayloadsV3(
  adapter: EventAdapterIdV3,
  events: readonly EventV3[],
  options: { generation_ended?: boolean } = {},
): CapabilityDriftPayloadV3[] {
  const generationEnded =
    options.generation_ended ?? events.some((event) => eventType(event) === "session.ended");
  if (!generationEnded) return [];

  return measurableDeliveries(events)
    .filter(({ signal, expected_count, observed_count }) => {
      const promised = adapterSignalSupportV3(adapter, signal);
      return (
        promised !== "unsupported" && promised !== "conditional" && expected_count > observed_count
      );
    })
    .map(({ signal, expected_count, observed_count }) => ({
      signal,
      promised: adapterSignalSupportV3(adapter, signal) as Exclude<
        CapabilitySupportV3,
        "unsupported"
      >,
      expected_count,
      observed_count,
      generation_ended: true,
    }));
}

export function measurableDeliveriesV3(events: readonly EventV3[]): CapabilityDeliveryV3[] {
  return measurableDeliveries(events);
}

function measurableDeliveries(events: readonly EventV3[]): CapabilityDeliveryV3[] {
  const counts = new Map<string, number>();
  const observed = new Map<string, number>();
  const increment = (map: Map<string, number>, key: string) =>
    map.set(key, (map.get(key) ?? 0) + 1);

  for (const event of events) {
    // Key-linked delegation events are written by a later pass, not by a
    // native hook, so they say nothing about the adapter's hook channels.
    if (isDelegationLinkEventV3(event as { provenance?: { source_event?: string } })) continue;
    const type = eventType(event);
    const payload = record((event as { payload?: unknown }).payload);
    switch (type) {
      case "session.started":
        increment(observed, "session_start");
        if (record(record(payload.runtime_attestation).model).state === "observed") {
          increment(observed, "model_identity");
        }
        break;
      case "session.ended":
        increment(observed, "session_end");
        break;
      case "turn.started":
        increment(counts, "turn_completion");
        break;
      case "turn.completed":
        increment(observed, "turn_completion");
        increment(counts, "harness_timing");
        increment(counts, "context_usage");
        increment(counts, "model_usage");
        increment(counts, "inference_timing");
        if (observationObserved(payload.harness)) increment(observed, "harness_timing");
        if (observationObserved(payload.usage)) increment(observed, "model_usage");
        if (observationObserved(payload.inference)) increment(observed, "inference_timing");
        break;
      case "tool.requested":
        increment(observed, "tool_request");
        increment(counts, "tool_result");
        break;
      case "tool.completed":
        increment(counts, "tool_request");
        increment(observed, "tool_result");
        increment(counts, "tool_duration");
        if (observationObserved(record(payload.span).duration_ms)) {
          increment(observed, "tool_duration");
        }
        break;
      case "wait.started":
        increment(counts, "permission");
        break;
      case "wait.ended":
        increment(observed, "permission");
        break;
      case "agent.started":
        increment(counts, "subagent");
        break;
      case "agent.completed":
        increment(observed, "subagent");
        break;
      case "context.compaction_started":
        increment(counts, "post_compaction");
        break;
      case "context.compaction_completed":
        increment(observed, "post_compaction");
        break;
      case "context.observed":
        if (observationObserved(payload.measurement)) increment(observed, "context_usage");
        break;
    }
  }

  const sessionExpected = events.length > 0 ? 1 : 0;
  const deliveries: CapabilityDeliveryV3[] = [
    delivery("session_start", sessionExpected, observed),
    delivery("session_end", sessionExpected, observed),
    deliveryFrom("turn_completion", counts, observed),
    delivery(
      "tool_request",
      Math.max(counts.get("tool_request") ?? 0, observed.get("tool_request") ?? 0),
      observed,
    ),
    deliveryFrom("tool_result", counts, observed),
    deliveryFrom("tool_duration", counts, observed),
    deliveryFrom("permission", counts, observed),
    deliveryFrom("subagent", counts, observed),
    deliveryFrom("post_compaction", counts, observed),
    deliveryFrom("context_usage", counts, observed),
    deliveryFrom("model_identity", new Map([["model_identity", sessionExpected]]), observed),
    deliveryFrom("model_usage", counts, observed),
    deliveryFrom("inference_timing", counts, observed),
    deliveryFrom("harness_timing", counts, observed),
  ];
  return deliveries.filter(({ expected_count }) => expected_count > 0);
}

function delivery(
  signal: AdapterSignalV3,
  expected_count: number,
  observed: Map<string, number>,
): CapabilityDeliveryV3 {
  return { signal, expected_count, observed_count: observed.get(signal) ?? 0 };
}

function deliveryFrom(
  signal: AdapterSignalV3,
  expected: Map<string, number>,
  observed: Map<string, number>,
): CapabilityDeliveryV3 {
  return delivery(signal, expected.get(signal) ?? 0, observed);
}

function eventType(event: EventV3): string {
  return String((event as { event_type?: unknown }).event_type ?? "");
}

function observationObserved(value: unknown): boolean {
  return record(value).state === "observed";
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

interface OpenClawCounts {
  boot: string;
  last: string;
  sequence: number;
  starts: number;
  completions: number;
  requests: number;
  results: number;
}

/**
 * Only certify a clean generation observed from the first committed row.
 * A gap, restart, eviction or uncertain write leaves the ledger authoritative.
 * The normal reader still owns all warnings and duplicate suppression.
 */
export class OpenClawDeliveryTracker {
  private readonly sessions = new Map<string, OpenClawCounts>();

  observe(event: EventV3, previous: string | undefined, committed: boolean): void {
    if (!("generation_id" in event.scope) || !event.scope.generation_id) return;
    const id = event.scope.generation_id;
    const { boot_id: boot, sequence } = event.producer;
    const counts = this.sessions.get(id);
    this.sessions.delete(id);
    if (
      !committed ||
      event.producer.producer_id !== "prd_openclaw-plugin" ||
      isDelegationLinkEventV3(event)
    )
      return;

    if (event.event_type === "session.started" && sequence === 1) {
      if (this.sessions.size >= 1024) {
        const oldest = this.sessions.keys().next().value;
        if (oldest !== undefined) this.sessions.delete(oldest);
      }
      this.sessions.set(id, {
        boot,
        last: event.event_id,
        sequence,
        starts: 0,
        completions: 0,
        requests: 0,
        results: 0,
      });
      return;
    }
    if (
      !counts ||
      counts.boot !== boot ||
      counts.sequence + 1 !== sequence ||
      counts.last !== previous
    )
      return;
    switch (event.event_type) {
      case "turn.started":
        counts.starts++;
        break;
      case "turn.completed":
        counts.completions++;
        break;
      case "tool.requested":
        counts.requests++;
        break;
      case "tool.completed":
        counts.results++;
        break;
      case "health.capability_drift":
      case "session.ended":
        return;
    }
    counts.sequence = sequence;
    counts.last = event.event_id;
    this.sessions.set(id, counts);
  }

  finish(event: EventV3, previous: string | undefined): boolean {
    if (!("generation_id" in event.scope) || !event.scope.generation_id) return false;
    const counts = this.sessions.get(event.scope.generation_id);
    this.sessions.delete(event.scope.generation_id);
    return (
      !!counts &&
      event.event_type === "session.ended" &&
      !isDelegationLinkEventV3(event) &&
      event.producer.producer_id === "prd_openclaw-plugin" &&
      counts.boot === event.producer.boot_id &&
      counts.sequence + 1 === event.producer.sequence &&
      counts.last === previous &&
      counts.starts === counts.completions &&
      counts.requests === counts.results
    );
  }
}
