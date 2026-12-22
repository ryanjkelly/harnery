import { Value } from "@sinclair/typebox/value";
import { sha256V3 } from "../events/v3/canonical.ts";
import { safeIntentDisplayV3 } from "../events/v3/live-feed.ts";
import { COMMAND_ERROR_LABELS } from "../events/v3/live-observation.ts";
import {
  SEMANTIC_INVALID_REASON_CODES,
  SEMANTIC_READ_MODEL_SCHEMA_VERSION,
  SEMANTIC_TAGS,
  type SemanticAgentReadModelV2,
  SemanticAgentReadModelV2Schema,
  type SemanticEvidenceObservationV1,
  type SemanticEvidenceV1,
  type SemanticField,
  type SemanticInvalidReasonCode,
  type SemanticMeaningV2,
  type SemanticModelReplyV2,
  SemanticModelReplyV2Schema,
  SemanticReaderReplySchema,
} from "./contract.ts";
import { citedIncidentExplanation, hasSpecificIncidentLabel } from "./incident-explanation.ts";

export interface SemanticValidationSuccess<T> {
  ok: true;
  value: T;
}

export interface SemanticValidationFailure {
  ok: false;
  issues: string[];
}

export type SemanticValidationResult<T> = SemanticValidationSuccess<T> | SemanticValidationFailure;

const PRIVATE_TEXT_PATTERNS: Array<[RegExp, string]> = [
  [
    /(?:^|\s)(?:[A-Za-z]:\\|\\\\|\/(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+|\.\.\/|\.harnery\/)/i,
    "path",
  ],
  [/https?:\/\//i, "url"],
  [/(?:^|\s)--[a-z][a-z0-9-]*(?:\s|=|$)/i, "command_flag"],
  [/(?:^|\s)[A-Z][A-Z0-9_]{2,}=/, "environment_assignment"],
  [/`[^`]+`/, "command_or_code"],
  [/\b(?:api[_-]?key|secret|password|token)\s*[:=]\s*\S+/i, "secret_shape"],
];

const FORBIDDEN_CLAIM_PATTERNS: Array<[RegExp, string]> = [
  [/\b\d{1,3}\s*%(?=\s|$|[.,])/, "percent_complete"],
  [/\b(?:minutes?|hours?|days?)\s+(?:left|remaining)\b/i, "time_remaining"],
  [/\b(?:frustrated|confused|happy|sad|excited|anxious|angry)\b/i, "emotion"],
  [/\b(?:excellent|great|poor|bad)\s+(?:quality|work)\b/i, "quality"],
];

const COMPLETION_LANGUAGE =
  /\b(?:complete|completed|done|finished|shipped|passed|succeeded|deployed|published)\b/i;
const FAILURE_LANGUAGE =
  /\b(?:errors?|failed|failures?|denied|timed out|timeout|malfunctioned|crashed)\b/i;
const NO_FAILURE_LANGUAGE =
  /\bno (?:(?:new|recent|other|recorded|unresolved) )?(?:errors?|failures?)\b/gi;
// Saying a failure has not been fixed claims no recovery.
const NO_RECOVERY_LANGUAGE =
  /\b(?:no|not|without)(?: (?:a|any|been|yet|recorded|logged|shown as|retried or))* (?:recovered|resolved|fixed|successful retry|retry (?:succeeded|passed|worked))\b/gi;
const NO_BLOCKER_LANGUAGE =
  /\b(?:no|not)(?: (?:been|yet|shown|reported|marked|recorded|explicit|explicitly|as|wait|or))* blocked\b/gi;
const DROPPABLE_FIELDS = ["monologue", "purpose", "recent_result", "next_step", "tags"] as const;
const RECOVERY_LANGUAGE =
  /\b(?:recovered|resolved|fixed|successful retry|retry (?:succeeded|passed|worked)|(?:passed|worked|succeeded) (?:on|after) (?:a |the )?retry)\b/i;
const DIAGNOSES = Object.values(COMMAND_ERROR_LABELS)
  .filter((label) => label !== COMMAND_ERROR_LABELS.search_no_match)
  .map((label) => label.toLowerCase());

type IncidentState = "unresolved" | "recovered";

/** An unresolved issue takes precedence. A lifecycle resume is never a successful retry. */
export function semanticIncident(
  evidence: SemanticEvidenceV1,
  state?: IncidentState,
):
  | {
      failure: SemanticEvidenceObservationV1;
      recovery?: SemanticEvidenceObservationV1;
    }
  | undefined {
  if (state !== "recovered") {
    const failure =
      evidence.attention?.kind === "error" && evidence.attention.outcome !== "recovered"
        ? evidence.attention
        : evidence.recent.find((item) => item.kind === "error" && item.outcome !== "recovered");
    if (failure) return { failure };
    if (state === "unresolved") return;
  }
  const failure = evidence.recent.find(
    (item) => item.kind === "error" && item.outcome === "recovered",
  );
  const recovery = evidence.recent.find(
    (item) => item.kind === "recovery" && item.outcome === "retry_succeeded",
  );
  if (failure && recovery) return { failure, recovery };
  return undefined;
}

export function hasSpecificIncidentReason(
  evidence: SemanticEvidenceV1,
  state?: IncidentState,
): boolean {
  const label = semanticIncident(evidence, state)?.failure.label;
  return hasSpecificIncidentLabel(label);
}

export function hasCitedIncidentExplanation(
  evidence: SemanticEvidenceV1,
  meaning?: SemanticMeaningV2,
  state?: IncidentState,
): boolean {
  const incident = semanticIncident(evidence, state);
  return Boolean(incident && citedIncidentExplanation(incident, meaning));
}

export function semanticPrivacyIssue(value: string): string | undefined {
  for (const [pattern, issue] of PRIVATE_TEXT_PATTERNS) {
    if (pattern.test(value)) return issue;
  }
  return undefined;
}

export function isSemanticPrivacySafe(value: string): boolean {
  return semanticPrivacyIssue(value) === undefined;
}

export function isSafeWorkStep(value: string): boolean {
  return (
    value.length <= 200 &&
    safeIntentDisplayV3(value) === value &&
    isSemanticPrivacySafe(value) &&
    !/[\\/]|\b[\w-]+\.[a-z]{1,10}\b/i.test(value)
  );
}

export function validateSemanticEvidencePrivacy(
  evidence: SemanticEvidenceV1,
): SemanticValidationResult<SemanticEvidenceV1> {
  const text: Array<[string, string | undefined]> = [
    ["task", evidence.task?.value],
    ["operation", evidence.operation?.label],
    ["attention", evidence.attention?.label],
    ...evidence.recent.map(
      (item, index) => [`recent[${index}]`, item.label] as [string, string | undefined],
    ),
  ];
  const issues = text.flatMap(([field, value]) => {
    if (!value) return [];
    const issue = semanticPrivacyIssue(value);
    return issue ? [`${field}:${issue}`] : [];
  });
  for (const step of evidence.work_steps ?? []) {
    if (!isSafeWorkStep(step.value)) issues.push("work_steps:private_description");
  }
  return issues.length ? { ok: false, issues } : { ok: true, value: evidence };
}

/** Bind the short references to this exact generation, digest and ordered citation list. */
export function semanticReaderRequestId(evidence: SemanticEvidenceV1): string {
  return sha256V3(
    JSON.stringify([evidence.generation_id, evidence.evidence_digest, evidence.evidence_event_ids]),
  ).slice(-32);
}

export function validateSemanticReaderReply(
  input: unknown,
  evidence: SemanticEvidenceV1,
): SemanticValidationResult<SemanticModelReplyV2> {
  // One bad optional field must not cost the operator a valid incident report,
  // or the rest of the report its line of dialogue. Drop only the fields that
  // failed and revalidate locally, without a second reader call. A failed
  // attention field still rejects the report: it is the error the operator needs.
  let reply = input;
  for (;;) {
    const verdict = validateReaderFields(reply, evidence);
    if (verdict.ok || !reply || typeof reply !== "object" || !("meaning" in reply)) return verdict;
    if (!reply.meaning || typeof reply.meaning !== "object") return verdict;
    const meaning: Record<string, unknown> = { ...reply.meaning };
    // A schema failure does not name its field, so only the line is worth a retry.
    const failed = verdict.issues.includes("schema:reader_reply")
      ? ["monologue"]
      : DROPPABLE_FIELDS.filter((name) =>
          verdict.issues.some((issue) => issue.startsWith(`${name}:`)),
        );
    const dropped = failed.filter((name) => name in meaning);
    if (dropped.length === 0) return verdict;
    for (const name of dropped) delete meaning[name];
    reply = { ...reply, meaning };
  }
}

function validateReaderFields(
  input: unknown,
  evidence: SemanticEvidenceV1,
): SemanticValidationResult<SemanticModelReplyV2> {
  if (!Value.Check(SemanticReaderReplySchema, input)) {
    return { ok: false, issues: ["schema:reader_reply"] };
  }
  if (input.request_id !== semanticReaderRequestId(evidence)) {
    return { ok: false, issues: ["request_mismatch"] };
  }
  const meaning: Record<string, unknown> = {};
  for (const [name, field] of Object.entries(input.meaning)) {
    const ids = field.evidence_event_ids.map(
      (position) => evidence.evidence_event_ids[position - 1],
    );
    if (ids.some((id) => id === undefined))
      return { ok: false, issues: [`${name}:unknown_citation`] };
    meaning[name] = { ...field, evidence_event_ids: ids };
  }
  // Only the full, canonical reply can cross the persistence boundary.
  return validateSemanticModelReply(
    {
      schema_version: SEMANTIC_READ_MODEL_SCHEMA_VERSION,
      generation_id: evidence.generation_id,
      evidence_digest: evidence.evidence_digest,
      meaning,
    },
    evidence,
  );
}

export function validateSemanticModelReply(
  input: unknown,
  evidence: SemanticEvidenceV1,
): SemanticValidationResult<SemanticModelReplyV2> {
  if (!Value.Check(SemanticModelReplyV2Schema, input)) {
    return {
      ok: false,
      issues: [...Value.Errors(SemanticModelReplyV2Schema, input)]
        .slice(0, 12)
        .map((error) => `schema:${error.path || "/"}:${error.message}`),
    };
  }
  const reply = input as SemanticModelReplyV2;
  const issues: string[] = [];
  if (reply.generation_id !== evidence.generation_id) issues.push("generation_mismatch");
  if (reply.evidence_digest !== evidence.evidence_digest) issues.push("evidence_digest_mismatch");

  const knownIds = new Set(evidence.evidence_event_ids);
  const unresolved = semanticIncident(evidence, "unresolved");
  const recovered = semanticIncident(evidence, "recovered");
  // With no failure anywhere in the evidence, saying so is accurate reporting.
  const failureFree =
    evidence.attention?.kind !== "error" &&
    !evidence.recent.some(
      (item) =>
        item.kind === "error" || item.outcome === "failed" || item.outcome === "retry_succeeded",
    );
  const results = new Set<string>();
  const blockers = new Set(evidence.waits.map((wait) => wait.event_id));
  if (evidence.lifecycle?.state === "blocked") blockers.add(evidence.lifecycle.event_id);
  const attention = new Set(blockers);
  if (unresolved) attention.add(unresolved.failure.event_id);
  if (recovered?.recovery) results.add(recovered.recovery.event_id);
  for (const item of evidence.recent) {
    if (item.kind === "claim-conflict") attention.add(item.event_id);
    if (
      item.kind === "progress" ||
      item.kind === "artifact" ||
      (item.kind === "terminal" && item.outcome !== "failed") ||
      (item.kind === "action" && item.outcome === "succeeded")
    )
      results.add(item.event_id);
  }
  for (const [name, field] of meaningFields(reply.meaning)) {
    if (name === "tags" && Array.isArray(field.value) && field.value.length === 0) {
      if (field.evidence_event_ids.length !== 0) issues.push("empty_tags_must_not_cite");
    } else if (field.evidence_event_ids.length === 0) {
      issues.push(`${name}:missing_citation`);
    }
    for (const eventId of field.evidence_event_ids) {
      if (!knownIds.has(eventId)) issues.push(`${name}:unknown_citation`);
    }
    if (name === "next_step") {
      if (field.basis !== "prediction" || field.confidence !== "low") {
        issues.push("next_step:must_be_low_confidence_prediction");
      }
    } else if (field.basis !== "model-synthesis") {
      issues.push(`${name}:must_be_model_synthesis`);
    }
    if (name === "expression_cue" && field.confidence === "high") {
      issues.push("expression_cue:confidence_must_be_medium_or_low");
    }
    const cites = (id?: string) => id !== undefined && field.evidence_event_ids.includes(id);
    const citesResult = field.evidence_event_ids.some((id) => results.has(id));
    // The successful retry is the proof. The failure alone never is. The summary
    // is the incident record, so it names both.
    const citesRetry =
      cites(recovered?.recovery?.event_id) &&
      (name !== "summary" || cites(recovered?.failure.event_id));
    if (
      ((name === "phase" && field.value === "recovering") ||
        (name === "tags" && Array.isArray(field.value) && field.value.includes("recovery"))) &&
      !citesRetry &&
      !cites(unresolved?.failure.event_id)
    ) {
      issues.push(`${name}:unsupported_recovery_language`);
    }
    if (name === "recent_result" && !citesResult)
      issues.push("recent_result:unsupported_evidence_kind");
    if (
      name === "attention" &&
      (!field.evidence_event_ids.some((id) => attention.has(id)) ||
        cites(recovered?.failure.event_id))
    ) {
      issues.push("attention:unsupported_evidence_kind");
    }
    if (typeof field.value === "string") {
      if (name === "monologue") {
        if (!field.value.trim() || /[\r\n]/.test(field.value))
          issues.push("monologue:unsupported_line");
        if (
          !cites(evidence.task?.event_id) &&
          !evidence.work_steps?.some((step) => cites(step.event_id)) &&
          !field.evidence_event_ids.some((id) => attention.has(id)) &&
          !citesRetry &&
          !evidence.recent.some(
            (item) =>
              (item.kind === "progress" || item.kind === "artifact") && cites(item.event_id),
          )
        )
          issues.push("monologue:missing_work_context");
        if (
          /\b(?:tool (?:actions?|calls?)|(?:tools?|commands?) (?:just )?(?:succeeded|ended)|diagnostic command|command line|exit code)\b/i.test(
            field.value,
          )
        )
          issues.push("monologue:generic_tool_narration");
        if (/\b(?:event|evidence)\s*#?\d+\b|[[(]\s*\d+(?:\s*,\s*\d+)*\s*[\])]/i.test(field.value))
          issues.push("monologue:inline_citation");
      }
      const privacyIssue = semanticPrivacyIssue(field.value);
      if (privacyIssue) issues.push(`${name}:privacy_${privacyIssue}`);
      for (const [pattern, issue] of FORBIDDEN_CLAIM_PATTERNS) {
        if (name === "monologue" && issue === "emotion") continue;
        if (pattern.test(field.value)) issues.push(`${name}:${issue}`);
      }
      const text = field.value.toLowerCase();
      const failures = [unresolved, recovered]
        .filter(
          (incident) => cites(incident?.failure.event_id) || (incident === recovered && citesRetry),
        )
        .map((incident) => incident?.failure.label?.toLowerCase() ?? "");
      const claimsUnrecordedDiagnosis = DIAGNOSES.some(
        (reason) => text.includes(reason) && !failures.some((label) => label.includes(reason)),
      );
      const wrongExit = [...text.matchAll(/\bexit(?: code)? (-?\d+)\b/g)].some(
        ([, code]) =>
          !failures.some((label) => label.includes(`(exit ${code})`)) &&
          !evidence.recent.some(
            (item) =>
              item.outcome === "no_match" &&
              cites(item.event_id) &&
              item.label?.includes(`(exit ${code})`),
          ),
      );
      if (
        (FAILURE_LANGUAGE.test(failureFree ? text.replace(NO_FAILURE_LANGUAGE, "") : text) &&
          !failures.length) ||
        claimsUnrecordedDiagnosis ||
        wrongExit
      ) {
        issues.push(`${name}:unsupported_error_language`);
      }
      // A DNS name that could not be resolved tells us nothing about recovery.
      // Likewise, a blocked request alone cannot establish a blocked session.
      const prose = failures.reduce(
        (value, label) => (label ? value.replaceAll(label, "") : value),
        text,
      );
      const claims = (value: string) =>
        recovered && !cites(unresolved?.failure.event_id)
          ? value
          : value.replace(NO_RECOVERY_LANGUAGE, "");
      if (RECOVERY_LANGUAGE.test(claims(prose)) && !citesRetry) {
        issues.push(`${name}:unsupported_recovery_language`);
      }
      if (
        /\bblocked\b/i.test(blockers.size ? prose : prose.replace(NO_BLOCKER_LANGUAGE, "")) &&
        (name !== "attention" || !field.evidence_event_ids.some((id) => blockers.has(id)))
      ) {
        issues.push(`${name}:unsupported_blocker_language`);
      }
      if (COMPLETION_LANGUAGE.test(claims(text)) && !citesResult) {
        issues.push(`${name}:unsupported_completion_language`);
      }
    }
  }

  if (reply.meaning.tags) {
    for (const tag of reply.meaning.tags.value) {
      if (!(SEMANTIC_TAGS as readonly string[]).includes(tag)) issues.push("tags:unsupported_tag");
    }
  }
  return issues.length ? { ok: false, issues: [...new Set(issues)] } : { ok: true, value: reply };
}

/** Reduce detailed validator messages to bounded, privacy-safe status categories. */
export function classifySemanticValidationIssues(
  issues: readonly string[],
): SemanticInvalidReasonCode[] {
  const found = new Set<SemanticInvalidReasonCode>();
  for (const issue of issues) {
    if (issue.startsWith("schema:")) found.add("schema");
    else if (
      issue === "generation_mismatch" ||
      issue === "evidence_digest_mismatch" ||
      issue === "request_mismatch"
    ) {
      found.add("identity");
    } else if (issue.includes("citation") || issue === "empty_tags_must_not_cite") {
      found.add("citation");
    } else if (issue.includes("must_be_model_synthesis") || issue.includes("prediction")) {
      found.add("basis");
    } else if (issue.includes("confidence")) found.add("confidence");
    else if (issue.includes(":privacy_")) found.add("privacy");
    else if (
      issue.includes("unsupported_") ||
      issue.endsWith(":percent_complete") ||
      issue.endsWith(":time_remaining") ||
      issue.endsWith(":emotion") ||
      issue.endsWith(":quality")
    ) {
      found.add("unsupported_claim");
    } else found.add("unknown");
  }
  if (found.size === 0) found.add("unknown");
  return SEMANTIC_INVALID_REASON_CODES.filter((code) => found.has(code));
}

export function validateSemanticReadModel(
  input: unknown,
  expected?: Pick<SemanticEvidenceV1, "instance_id" | "generation_id" | "evidence_digest">,
): SemanticValidationResult<SemanticAgentReadModelV2> {
  if (!Value.Check(SemanticAgentReadModelV2Schema, input)) {
    return {
      ok: false,
      issues: [...Value.Errors(SemanticAgentReadModelV2Schema, input)]
        .slice(0, 12)
        .map((error) => `schema:${error.path || "/"}:${error.message}`),
    };
  }
  const value = input as SemanticAgentReadModelV2;
  const issues: string[] = [];
  if (expected) {
    if (value.instance_id !== expected.instance_id) issues.push("instance_mismatch");
    if (value.generation_id !== expected.generation_id) issues.push("generation_mismatch");
    if (value.source.evidence_digest !== expected.evidence_digest) {
      issues.push("evidence_digest_mismatch");
    }
  }
  return issues.length ? { ok: false, issues } : { ok: true, value };
}

function meaningFields(meaning: SemanticMeaningV2): Array<[string, SemanticField<unknown>]> {
  return (Object.entries(meaning) as Array<[string, SemanticField<unknown>]>).filter(([, value]) =>
    Boolean(value && typeof value === "object" && Array.isArray(value.evidence_event_ids)),
  );
}
