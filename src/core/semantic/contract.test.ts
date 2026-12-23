import { describe, expect, test } from "bun:test";
import { Value } from "@sinclair/typebox/value";
import { COMMAND_ERROR_LABELS } from "../events/v3/live-observation.ts";
import {
  SEMANTIC_PROMPT_CONTRACT_VERSION,
  SemanticAgentReadModelV2Schema,
  type SemanticEvidenceV1,
  SemanticEvidenceV1Schema,
  type SemanticModelReplyV2,
  SemanticReaderReplySchema,
} from "./contract.ts";
import { buildSemanticPrompt } from "./prompt.ts";
import {
  classifySemanticValidationIssues,
  hasCitedIncidentExplanation,
  hasSpecificIncidentReason,
  isSemanticPrivacySafe,
  semanticReaderRequestId,
  validateSemanticEvidencePrivacy,
  validateSemanticModelReply,
  validateSemanticReaderReply,
} from "./validate.ts";

const EVENT_ONE = "evt_01922e33-7abc-7def-8abc-0123456789ab";
const EVENT_TWO = "evt_01922e33-7abd-7def-8abc-0123456789ab";
const FAILURE = "evt_01922e33-7abe-7def-8abc-0123456789ac";
const RETRY = "evt_01922e33-7abf-7def-8abc-0123456789ad";
const GENERATION = "gen_01922e33-7abc-7def-8abc-0123456789ab";
const DIGEST = `sha256:${"a".repeat(64)}` as const;

function evidence(): SemanticEvidenceV1 {
  return {
    schema_version: 1,
    evidence_contract_version: 1,
    instance_id: "inst_fixture",
    generation_id: GENERATION,
    source_harness: "codex",
    source: {
      ledger_genesis_id: "gex_fixture",
      observed_through_event_id: EVENT_TWO,
      observed_through_ts: "2026-08-22T20:00:00.000Z",
    },
    task: { value: "Implement semantic reading", event_id: EVENT_ONE },
    operation: { category: "test", label: "Testing", event_id: EVENT_TWO },
    waits: [],
    recent: [
      {
        kind: "progress",
        event_id: EVENT_TWO,
        observed_at: "2026-08-22T20:00:00.000Z",
        label: "Tests passed",
        outcome: "succeeded",
      },
    ],
    evidence_event_ids: [EVENT_ONE, EVENT_TWO],
    evidence_digest: DIGEST,
  };
}

function reply(): SemanticModelReplyV2 {
  return {
    schema_version: 2,
    generation_id: GENERATION,
    evidence_digest: DIGEST,
    meaning: {
      headline: {
        value: "Verifying semantic reading",
        basis: "model-synthesis",
        confidence: "high",
        evidence_event_ids: [EVENT_ONE, EVENT_TWO],
      },
      summary: {
        value: "The agent is testing the semantic read-model contract.",
        basis: "model-synthesis",
        confidence: "high",
        evidence_event_ids: [EVENT_ONE, EVENT_TWO],
      },
      phase: {
        value: "verifying",
        basis: "model-synthesis",
        confidence: "high",
        evidence_event_ids: [EVENT_TWO],
      },
      expression_cue: {
        value: "verifying",
        basis: "model-synthesis",
        confidence: "medium",
        evidence_event_ids: [EVENT_TWO],
      },
      recent_result: {
        value: "Contract tests passed.",
        basis: "model-synthesis",
        confidence: "high",
        evidence_event_ids: [EVENT_TWO],
      },
      next_step: {
        value: "Inspect the persisted document.",
        basis: "prediction",
        confidence: "low",
        evidence_event_ids: [EVENT_TWO],
      },
      tags: {
        value: ["verification"],
        basis: "model-synthesis",
        confidence: "medium",
        evidence_event_ids: [EVENT_TWO],
      },
    },
  };
}

describe("semantic read-model contract", () => {
  const diagnosis = "Expected text missing from page (exit 1)";

  function incidentSource(recovered = false): SemanticEvidenceV1 {
    const source = evidence();
    const observed_at = source.source.observed_through_ts;
    const failure = {
      kind: "error" as const,
      event_id: FAILURE,
      observed_at,
      label: diagnosis,
      outcome: recovered ? "recovered" : "unresolved",
      error_class: "page_content_mismatch",
    };
    source.recent.unshift(failure);
    source.evidence_event_ids.push(FAILURE);
    if (recovered) {
      source.recent.push({
        kind: "recovery",
        event_id: RETRY,
        observed_at,
        label: "Retry succeeded",
        outcome: "retry_succeeded",
      });
      source.evidence_event_ids.push(RETRY);
    } else source.attention = failure;
    return source;
  }

  test("every public failure label survives privacy and citation checks, even DNS resolution errors", () => {
    for (const [code, reason] of Object.entries(COMMAND_ERROR_LABELS)) {
      if (code === "search_no_match") continue;
      const source = incidentSource();
      const label = `${reason} (exit 1)`;
      Object.assign(source.attention!, { label, error_class: code });
      const candidate = reply();
      candidate.meaning.summary.evidence_event_ids = [FAILURE];
      candidate.meaning.summary.value = label;
      expect(validateSemanticEvidencePrivacy(source).ok).toBe(true);
      const validated = validateSemanticModelReply(candidate, source);
      if (!validated.ok) throw new Error(`${code}: ${validated.issues.join(", ")}`);
      expect(hasSpecificIncidentReason(source)).toBe(
        !["exit_status_only", "diagnostic_absent", "diagnostic_unrecognized"].includes(code),
      );
      candidate.meaning.summary.value += ". The issue was resolved.";
      expect(validateSemanticModelReply(candidate, source).ok).toBe(false);
    }
  });

  test("accepts a true statement that nothing failed, and only when nothing did", () => {
    const candidate = reply();
    for (const line of [
      "No errors appear in recent events.",
      "Tests ran with no recent failures.",
    ]) {
      candidate.meaning.summary.value = line;
      expect(validateSemanticModelReply(candidate, evidence()).ok).toBe(true);
      expect(validateSemanticModelReply(candidate, incidentSource()).ok).toBe(false);
    }
    candidate.meaning.summary.value = "No errors remain, but the build failed.";
    expect(validateSemanticModelReply(candidate, evidence()).ok).toBe(false);
  });

  test("counts a quoted diagnosis with the failure citation, not unrelated sentences or bare IDs", () => {
    const source = incidentSource();
    const candidate = reply();
    expect(hasSpecificIncidentReason(source)).toBe(true);
    candidate.meaning.summary.evidence_event_ids = [FAILURE];
    expect(hasCitedIncidentExplanation(source, candidate.meaning)).toBe(false);
    candidate.meaning.summary.value = diagnosis;
    expect(hasCitedIncidentExplanation(source, candidate.meaning)).toBe(true);
    expect(validateSemanticModelReply(candidate, source).ok).toBe(true);
    candidate.meaning.summary.evidence_event_ids = [EVENT_TWO];
    expect(hasCitedIncidentExplanation(source, candidate.meaning)).toBe(false);
    expect(validateSemanticModelReply(candidate, source)).toEqual({
      ok: false,
      issues: ["summary:unsupported_error_language"],
    });
  });

  test("rejects invented diagnoses, exit codes, fixes and blockers even with a genuine failure citation", () => {
    const source = incidentSource();
    for (const value of [
      "Permission denied",
      "Command failed (exit 126)",
      "Retry succeeded",
      "The issue was resolved",
    ]) {
      const candidate = reply();
      candidate.meaning.summary = {
        ...candidate.meaning.summary,
        value,
        evidence_event_ids: [FAILURE, EVENT_TWO],
      };
      const result = validateSemanticModelReply(candidate, source);
      expect(result.ok).toBe(false);
      if (!result.ok)
        expect(classifySemanticValidationIssues(result.issues)).toEqual(["unsupported_claim"]);
    }
    const candidate = reply();
    candidate.meaning.attention = {
      ...candidate.meaning.summary,
      value: "Work is blocked.",
      evidence_event_ids: [FAILURE],
    };
    expect(validateSemanticModelReply(candidate, source)).toEqual({
      ok: false,
      issues: ["attention:unsupported_blocker_language"],
    });
  });

  test("requires the correlated pair for a recovery and expands compact citations before validation", () => {
    const source = incidentSource(true);
    const wire = readerReply(source);
    wire.meaning.summary.value = `${diagnosis}. Retry succeeded.`;
    for (const refs of [[3, 2], [4], [3]]) {
      wire.meaning.summary.evidence_event_ids = refs;
      expect(validateSemanticReaderReply(wire, source).ok).toBe(false);
    }
    wire.meaning.summary.evidence_event_ids = [3, 4];
    const accepted = validateSemanticReaderReply(wire, source);
    expect(accepted.ok).toBe(true);
    if (!accepted.ok) return;
    const { meaning } = accepted.value;
    expect(meaning.summary.evidence_event_ids).toEqual([FAILURE, RETRY]);
    expect(hasCitedIncidentExplanation(source, meaning)).toBe(true);
    meaning.attention = { ...meaning.summary, value: diagnosis, evidence_event_ids: [FAILURE] };
    expect(validateSemanticModelReply(accepted.value, source)).toEqual({
      ok: false,
      issues: ["attention:unsupported_evidence_kind"],
    });
    meaning.summary.evidence_event_ids = [FAILURE];
    expect(hasCitedIncidentExplanation(source, meaning)).toBe(false);
  });

  test("accepts the successful retry as proof outside the summary, and a line that reacts to it", () => {
    const source = incidentSource(true);
    const wire = readerReply(source);
    const field = wire.meaning.headline;
    const headline = (evidence_event_ids: number[]) => ({
      ...field,
      value: "Retry succeeded",
      evidence_event_ids,
    });
    wire.meaning.headline = headline([4]);
    wire.meaning.monologue = {
      ...field,
      value: "That worked. Now for the rest.",
      evidence_event_ids: [4],
    };
    expect(validateSemanticReaderReply(wire, source)).toMatchObject({
      ok: true,
      value: { meaning: { monologue: { value: "That worked. Now for the rest." } } },
    });
    wire.meaning.headline = headline([3]);
    expect(validateSemanticReaderReply(wire, source).ok).toBe(false);
  });

  test("accepts that work is not blocked only when nothing blocks it", () => {
    const source = incidentSource();
    const candidate = reply();
    const summary = candidate.meaning.summary;
    summary.evidence_event_ids = [FAILURE];
    for (const line of ["Work is not marked as blocked.", "No explicit wait or blocked state."]) {
      summary.value = `${diagnosis}. ${line}`;
      expect(validateSemanticModelReply(candidate, source).ok).toBe(true);
    }
    source.lifecycle = { state: "blocked", event_id: EVENT_TWO };
    expect(validateSemanticModelReply(candidate, source).ok).toBe(false);
    delete source.lifecycle;
    summary.value = `${diagnosis}. Work is blocked.`;
    expect(validateSemanticModelReply(candidate, source).ok).toBe(false);
  });

  test("neither a no-match action nor a session resume supports a failure or successful retry", () => {
    const source = evidence();
    source.recent = [
      {
        kind: "action",
        outcome: "no_match",
        event_id: EVENT_ONE,
        observed_at: source.source.observed_through_ts,
      },
      {
        kind: "recovery",
        outcome: "succeeded",
        event_id: EVENT_TWO,
        observed_at: source.source.observed_through_ts,
      },
    ];
    const candidate = reply();
    delete candidate.meaning.recent_result;
    for (const text of [
      "Search failed",
      "An error occurred",
      "The retry worked",
      "The search passed",
    ]) {
      candidate.meaning.summary.value = text;
      expect(validateSemanticModelReply(candidate, source).ok).toBe(false);
    }
    candidate.meaning.summary.value = "The search found no matches.";
    expect(validateSemanticModelReply(candidate, source).ok).toBe(true);
    candidate.meaning.phase.value = "recovering";
    candidate.meaning.tags!.value = ["recovery"];
    expect(validateSemanticModelReply(candidate, source)).toEqual({
      ok: false,
      issues: ["phase:unsupported_recovery_language", "tags:unsupported_recovery_language"],
    });
  });

  test("accepts one evidence-cited model reply", () => {
    const source = evidence();
    expect(Value.Check(SemanticEvidenceV1Schema, source)).toBe(true);
    expect(validateSemanticModelReply(reply(), source)).toEqual({ ok: true, value: reply() });
  });

  function readerReply(source: SemanticEvidenceV1) {
    return {
      request_id: semanticReaderRequestId(source),
      meaning: Object.fromEntries(
        Object.entries(reply().meaning).map(([name, field]) => [
          name,
          {
            ...field,
            evidence_event_ids: field.evidence_event_ids.map(
              (id) => source.evidence_event_ids.indexOf(id) + 1,
            ),
          },
        ]),
      ),
    };
  }

  test("keeps native schema and the entire prefix identical between unrelated sessions", () => {
    const source = evidence();
    const first = buildSemanticPrompt(source);
    const other = buildSemanticPrompt({
      ...source,
      source_harness: "claude-code",
      generation_id: "gen_01922e33-7abe-7def-8abc-0123456789ab",
      evidence_digest: `sha256:${"b".repeat(64)}`,
      evidence_event_ids: [EVENT_TWO],
      task: undefined,
    });
    const [prefix, suffix] = first.prompt.split("Evidence JSON begins after this line:\n");
    const [secondPrefix, secondSuffix] = other.prompt.split(
      "Evidence JSON begins after this line:\n",
    );
    expect(prefix).toBe(secondPrefix);
    expect(prefix).toContain(JSON.stringify(first.response_schema));
    expect(JSON.stringify(first.response_schema)).toBe(JSON.stringify(other.response_schema));
    expect(suffix).not.toBe(secondSuffix);
    expect(first.prompt).not.toContain(EVENT_ONE);
    expect(first.prompt).not.toContain(GENERATION);
    expect(first.prompt).not.toContain(DIGEST);
    expect(JSON.parse(suffix)).toMatchObject({
      request_id: semanticReaderRequestId(source),
      task: { event_id: 1 },
      operation: { event_id: 2 },
      recent: [{ event_id: 2 }],
      evidence_event_ids: [1, 2],
    });
    expect(JSON.parse(secondSuffix)).toMatchObject({
      operation: { event_id: 1 },
      recent: [{ event_id: 1 }],
      evidence_event_ids: [1],
    });
    expect(() => buildSemanticPrompt({ ...source, evidence_event_ids: [EVENT_ONE] })).toThrow(
      "unlisted event",
    );
    expect(() =>
      buildSemanticPrompt({ ...source, task: { event_id: EVENT_ONE, value: "Read /tmp/private" } }),
    ).toThrow("privacy");
  });

  test("binds the compact IDs before expanding all citations to real event IDs", () => {
    const source = evidence();
    const wire = readerReply(source);
    expect(Value.Check(SemanticReaderReplySchema, wire)).toBe(true);
    expect(validateSemanticReaderReply(wire, source)).toEqual({ ok: true, value: reply() });
    for (const mismatch of [
      { generation_id: "gen_01922e33-7abe-7def-8abc-0123456789ab" },
      { evidence_digest: `sha256:${"b".repeat(64)}` },
      { evidence_event_ids: [EVENT_TWO, EVENT_ONE] },
    ]) {
      const result = validateSemanticReaderReply(wire, { ...source, ...mismatch });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(classifySemanticValidationIssues(result.issues)).toEqual(["identity"]);
    }
    for (const refs of [[0], [-1], [1.1], [1, 1], [3], [65], ["2"], [EVENT_TWO], []]) {
      const invalid = readerReply(source);
      const meaning = {
        ...invalid.meaning,
        phase: { ...invalid.meaning.phase, evidence_event_ids: refs },
      };
      expect(validateSemanticReaderReply({ ...invalid, meaning }, source).ok).toBe(false);
    }
    wire.meaning.recent_result.evidence_event_ids = [1];
    const { recent_result: _dropped, ...rest } = reply().meaning;
    expect(validateSemanticReaderReply(wire, source)).toEqual({
      ok: true,
      value: { ...reply(), meaning: rest },
    });
    wire.meaning.summary.value = "The work is finished.";
    wire.meaning.summary.evidence_event_ids = [1];
    const unsupported = validateSemanticReaderReply(wire, source);
    expect(unsupported.ok).toBe(false);
    if (!unsupported.ok)
      expect(classifySemanticValidationIssues(unsupported.issues)).toEqual(["unsupported_claim"]);
  });

  test("binds an imagined thought to the same evidence and drops only an invalid line", () => {
    const source = evidence();
    const wire = readerReply(source);
    const monologue = {
      ...wire.meaning.headline,
      value: "One test for that edge case.",
      evidence_event_ids: [1],
    };
    wire.meaning.monologue = monologue;
    expect(validateSemanticReaderReply(wire, source)).toMatchObject({
      ok: true,
      value: { meaning: { monologue: { ...monologue, evidence_event_ids: [EVENT_ONE] } } },
    });
    for (const invalid of [
      { value: "x".repeat(73) },
      { value: " " },
      { value: "Line one\nLine two" },
      { value: "I found /tmp/private" },
      { value: "Checking the columns (task event 2)." },
      { value: "Checking the columns (2)" },
      { value: "Checking the columns [1, 2]." },
      { value: "I passed all the tests!" },
      { evidence_event_ids: [3] },
      { evidence_event_ids: [] },
    ]) {
      wire.meaning.monologue = { ...monologue, ...invalid };
      expect(validateSemanticReaderReply(wire, source)).toEqual({ ok: true, value: reply() });
    }
    wire.meaning.monologue = monologue;
    wire.meaning.recent_result.evidence_event_ids = [1];
    expect(validateSemanticReaderReply(wire, source)).toMatchObject({
      ok: true,
      value: { meaning: { monologue: { value: monologue.value } } },
    });
    wire.meaning.summary.evidence_event_ids = [];
    expect(validateSemanticReaderReply(wire, source).ok).toBe(false);
  });

  test("accepts that a failure is not fixed, never that it is", () => {
    const candidate = reply();
    const check = (value: string) => {
      candidate.meaning.summary = {
        ...candidate.meaning.summary,
        value: `${diagnosis}${value}`,
        evidence_event_ids: [FAILURE],
      };
      return validateSemanticModelReply(candidate, incidentSource()).ok;
    };
    for (const line of [
      "; no successful retry recorded.",
      " has not been resolved.",
      ", not recovered.",
      ", but no retry succeeded.",
    ])
      expect(check(line)).toBe(true);
    for (const line of [
      " was resolved.",
      "; a successful retry was recorded.",
      ", not slow and now fixed.",
    ])
      expect(check(line)).toBe(false);
  });

  function dialogueCue(source: SemanticEvidenceV1) {
    return JSON.parse(
      buildSemanticPrompt(source).prompt.split("Evidence JSON begins after this line:\n")[1],
    );
  }

  test("asks for a thought about the work without dictating a first-person report", () => {
    const source = evidence();
    source.work_steps = [{ value: "Check missing columns in the export", event_id: EVENT_TWO }];
    const prompt = buildSemanticPrompt(source).prompt;
    expect(prompt).toContain("one imagined thought");
    expect(prompt).toContain("Only monologue may show feeling.");
    expect(prompt).toContain("First decide what kind of moment this is");
    expect(prompt).not.toMatch(
      /ask the specific question|question_event_ids|Otherwise use a statement/,
    );
    expect(prompt).not.toMatch(/questions are rare|fictional\s+dialogue/i);
    expect(prompt).toContain("Do not restate the step");
    expect(prompt).toContain("keep the uncertainty");
    expect(prompt).toContain("Leave generic errors to the summary");
    expect(prompt).toContain("If it fits, say what they are doing about it");
    expect(prompt).toContain("Use five to ten words in all.");
    expect(prompt).not.toMatch(/Do not open with|Avoid need, needs|Skip progress reports/);
    expect(prompt).not.toMatch(/first-person self-talk|standalone status update/i);
    expect(prompt).not.toMatch(/examples of tone|stubborn comma|monologue_style/i);
    expect(dialogueCue(source)).toMatchObject({
      task: { value: source.task!.value, event_id: 1 },
      work_steps: [{ value: source.work_steps[0].value, event_id: 2 }],
    });
    source.work_steps[0].value = "Email a@example.com";
    expect(() => buildSemanticPrompt(source)).toThrow(/privacy/);
  });

  test("a generic action cannot support dialogue on its own", () => {
    const source = evidence();
    source.recent[0].kind = "action";
    const wire = readerReply(source);
    wire.meaning.monologue = {
      ...wire.meaning.headline,
      value: "That last export column needs another look.",
      evidence_event_ids: [2],
    };
    expect(validateSemanticReaderReply(wire, source)).toEqual({ ok: true, value: reply() });
    source.work_steps = [{ value: "Check export columns", event_id: EVENT_TWO }];
    expect(validateSemanticReaderReply(wire, source)).toMatchObject({
      ok: true,
      value: { meaning: { monologue: { value: wire.meaning.monologue.value } } },
    });
    for (const line of [
      "Just me and this command line.",
      "Checking the export. A command just succeeded.",
    ]) {
      wire.meaning.monologue.value = line;
      expect(validateSemanticReaderReply(wire, source)).toEqual({ ok: true, value: reply() });
    }
  });

  test("questions and statements use the same work citations, even without an obstacle", () => {
    const source = evidence();
    source.work_steps = [{ value: "Check the export labels", event_id: EVENT_TWO }];
    source.recent[0].kind = "action";
    const wire = readerReply(source);
    for (const value of ["Which week does that total cover?", "Those dates look clearer now."]) {
      for (const position of [1, 2]) {
        wire.meaning.monologue = {
          ...wire.meaning.headline,
          value,
          evidence_event_ids: [position],
        };
        expect(validateSemanticReaderReply(wire, source)).toMatchObject({
          ok: true,
          value: { meaning: { monologue: { value } } },
        });
      }
      delete source.work_steps;
      expect(validateSemanticReaderReply(wire, source)).toEqual({ ok: true, value: reply() });
      source.work_steps = [{ value: "Check the export labels", event_id: EVENT_TWO }];
    }
  });

  test("only imagined dialogue may express emotion", () => {
    const source = evidence();
    const wire = readerReply(source);
    const value = "Happy with how those labels look!";
    wire.meaning.monologue = { ...wire.meaning.headline, value, evidence_event_ids: [1] };
    expect(validateSemanticReaderReply(wire, source)).toMatchObject({
      ok: true,
      value: { meaning: { monologue: { value } } },
    });
    wire.meaning.summary.value = "The agent is happy with the labels.";
    expect(validateSemanticReaderReply(wire, source)).toMatchObject({
      ok: false,
      issues: ["summary:emotion"],
    });
  });

  test("rejects unsupported or overconfident expression cues", () => {
    const source = evidence();
    const overconfident = reply();
    overconfident.meaning.expression_cue!.confidence = "high";
    const confidence = validateSemanticModelReply(overconfident, source);
    expect(confidence.ok).toBe(false);
    if (!confidence.ok) {
      expect(confidence.issues.some((issue) => issue.startsWith("schema:"))).toBe(true);
    }

    const authoritative = reply() as unknown as {
      meaning: { expression_cue: { value: string } };
    };
    authoritative.meaning.expression_cue.value = "blocked";
    const cue = validateSemanticModelReply(authoritative, source);
    expect(cue.ok).toBe(false);
    if (!cue.ok) expect(cue.issues.some((issue) => issue.startsWith("schema:"))).toBe(true);
  });

  test("allows unavailable readers to omit unresolved model attestation", () => {
    const document = {
      schema_version: 2,
      instance_id: "inst_fixture",
      generation_id: GENERATION,
      reader_outcome: "unavailable",
      source: {
        ledger_genesis_id: "gex_fixture",
        evidence_digest: DIGEST,
        observed_through_event_id: EVENT_TWO,
        observed_through_ts: "2026-08-22T20:00:00.000Z",
      },
      reader: {
        harness: "claude-code",
        configured_model: "haiku-5.5",
        prompt_contract_version: SEMANTIC_PROMPT_CONTRACT_VERSION,
      },
      receipt: { reason_code: "authentication_unavailable" },
      generated_at: "2026-08-22T20:00:01.000Z",
    };
    expect(Value.Check(SemanticAgentReadModelV2Schema, document)).toBe(true);
    expect(Value.Check(SemanticAgentReadModelV2Schema, { ...document, schema_version: 1 })).toBe(
      false,
    );
  });

  test("requires resolved reader identity for accepted output", () => {
    const document = {
      schema_version: 2,
      instance_id: "inst_fixture",
      generation_id: GENERATION,
      reader_outcome: "accepted",
      source: {
        ledger_genesis_id: "gex_fixture",
        evidence_digest: DIGEST,
        observed_through_event_id: EVENT_TWO,
        observed_through_ts: "2026-08-22T20:00:00.000Z",
      },
      reader: {
        harness: "codex",
        configured_model: "gpt-6-luna",
        prompt_contract_version: SEMANTIC_PROMPT_CONTRACT_VERSION,
      },
      meaning: reply().meaning,
      generated_at: "2026-08-22T20:00:01.000Z",
    };
    expect(Value.Check(SemanticAgentReadModelV2Schema, document)).toBe(false);
  });

  test("rejects private path, command, environment, URL, and secret sentinels", () => {
    const sentinels = [
      "Inspect /home/person/private/file.ts",
      "Open C:\\Users\\person\\secret.txt",
      "Run `git status --short`",
      "Use --dangerously-skip-permissions",
      "Read API_TOKEN=super-secret",
      "Fetch https://private.example.test/path",
      "password: hunter2",
    ];
    for (const sentinel of sentinels) expect(isSemanticPrivacySafe(sentinel)).toBe(false);
    const source = evidence();
    source.operation = { ...source.operation!, label: sentinels[0]! };
    expect(validateSemanticEvidencePrivacy(source).ok).toBe(false);
  });

  test("rejects adversarial reducer labels before they reach a model", () => {
    const source = evidence();
    source.operation = {
      ...source.operation!,
      label: "Testing /private/reducer-leak --token=abc",
    };
    expect(validateSemanticEvidencePrivacy(source)).toEqual({
      ok: false,
      issues: ["operation:path"],
    });
  });

  test("rejects private sentinels in model meaning before local persistence", () => {
    const source = evidence();
    const invalid = reply();
    invalid.meaning.summary.value = "Inspect /private/model-output before continuing.";
    invalid.meaning.next_step!.value = "Open https://private.example.test/review.";
    const result = validateSemanticModelReply(invalid, source);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issues).toContain("summary:privacy_path");
      expect(result.issues).toContain("next_step:privacy_url");
    }
  });

  test("permits absent or empty tags without fabricated citations", () => {
    const source = evidence();
    const withoutTags = reply();
    delete (withoutTags.meaning as { tags?: unknown }).tags;
    expect(validateSemanticModelReply(withoutTags, source).ok).toBe(true);

    const emptyTags = reply();
    emptyTags.meaning.tags = {
      value: [],
      basis: "model-synthesis",
      confidence: "medium",
      evidence_event_ids: [],
    };
    expect(validateSemanticModelReply(emptyTags, source).ok).toBe(true);
  });

  test("rejects unknown citations and unsupported completion or attention claims", () => {
    const source = evidence();
    const invalid = reply();
    invalid.meaning.summary.evidence_event_ids = ["evt_01922e33-7abe-7def-8abc-0123456789ab"];
    invalid.meaning.summary.value = "Work is 80% complete.";
    invalid.meaning.attention = {
      value: "The agent is blocked.",
      basis: "model-synthesis",
      confidence: "high",
      evidence_event_ids: [EVENT_ONE],
    };
    const result = validateSemanticModelReply(invalid, source);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issues).toContain("summary:unknown_citation");
      expect(result.issues).toContain("summary:percent_complete");
      expect(result.issues).toContain("attention:unsupported_evidence_kind");
      expect(classifySemanticValidationIssues(result.issues)).toEqual([
        "citation",
        "unsupported_claim",
      ]);
    }
  });

  test("rejects stale output for an earlier evidence digest", () => {
    const source = evidence();
    source.evidence_digest = `sha256:${"b".repeat(64)}`;
    expect(validateSemanticModelReply(reply(), source)).toEqual({
      ok: false,
      issues: ["evidence_digest_mismatch"],
    });
  });
});
