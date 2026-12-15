"use client";

import { Camera, Download, History, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { AgentChip, AgentChipProvider } from "@/components/AgentChip";
import type { CodecCardAuditFinding, CodecCardAuditReport } from "@/lib/codec/card-audit";
import {
  type CodecCardCapture,
  captureCodecCards,
  validAuditTime,
  validCapture,
} from "@/lib/codec/card-capture";
import type { CodecScene } from "@/lib/codec/contracts";
import { TONE } from "@/lib/tone";
import styles from "./codecCardAudit.module.css";

const STORAGE_KEY = "harnery.codec.card-audits.v1";
const HISTORY_LIMIT = 10;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Both persisted history and network responses are untrusted browser inputs. */
export function isCodecCardAuditReport(value: unknown): value is CodecCardAuditReport {
  if (!isRecord(value) || !validCapture(value.capture) || !isRecord(value.summary)) return false;
  const authority = value.authority_read_state;
  return (
    validAuditTime(value.checked_at) &&
    isRecord(authority) &&
    (authority.ok === true || (authority.ok === false && typeof authority.reason === "string")) &&
    typeof value.summary.checked === "number" &&
    Number.isInteger(value.summary.checked) &&
    value.summary.checked >= 0 &&
    value.summary.checked <=
      (authority.ok ? value.capture.cards.filter((card) => !card.machine).length : 0) &&
    Array.isArray(value.findings) &&
    value.findings.every(
      (finding) =>
        isRecord(finding) &&
        ["instance_id", "display_name", "field", "explanation"].every(
          (field) => typeof finding[field] === "string",
        ) &&
        (finding.machine === undefined || typeof finding.machine === "string") &&
        (finding.card === null || typeof finding.card === "string") &&
        (finding.known === null || typeof finding.known === "string") &&
        (finding.severity === "mismatch" || finding.severity === "unverified"),
    ) &&
    value.summary.mismatches ===
      value.findings.filter((item) => item.severity === "mismatch").length &&
    value.summary.unverified === value.findings.length - value.summary.mismatches
  );
}

export function codecCardAuditHistory(value: unknown): CodecCardAuditReport[] {
  return Array.isArray(value) ? value.filter(isCodecCardAuditReport).slice(0, HISTORY_LIMIT) : [];
}

function formatTime(timestamp: string): string {
  return new Date(timestamp).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "medium",
  });
}

function download(snapshot: CodecCardCapture | CodecCardAuditReport): void {
  const capture = "capture" in snapshot ? snapshot.capture : snapshot;
  const blob = new Blob([JSON.stringify(snapshot, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `codec-card-snapshot-${capture.captured_at.replace(/[:.]/g, "-")}.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function resultLabel(report: CodecCardAuditReport): string {
  const { mismatches, unverified, checked } = report.summary;
  const counts = `${mismatches} difference${mismatches === 1 ? "" : "s"} · ${unverified} unverified`;
  if (!report.authority_read_state.ok) return `Coordination unavailable · ${counts}`;
  if (mismatches || unverified) return counts;
  return checked ? "Compared fields matched" : "No cards to compare";
}

function Finding({ finding }: { finding: CodecCardAuditFinding }) {
  const mismatch = finding.severity === "mismatch";
  const value = (text: string | null) =>
    finding.field === "name" && text ? <AgentChip name={text} prefix="" /> : (text ?? "None");
  return (
    <li className={styles.finding}>
      <div className={styles.row}>
        <strong className={mismatch ? TONE.warn.text : TONE.neutral.text}>
          {mismatch ? "Difference" : "Unverified"}
        </strong>
        <AgentChip name={finding.display_name} prefix="" />
        {finding.machine && <span>{finding.machine}</span>}
        <span>{finding.field}</span>
      </div>
      <code className={styles.session}>{finding.instance_id}</code>
      {(finding.card !== null || finding.known !== null) && (
        <dl className={styles.values}>
          <dt>Snapshot</dt>
          <dd>{value(finding.card)}</dd>
          <dt>Coordination</dt>
          <dd>{value(finding.known)}</dd>
        </dl>
      )}
      <p>{finding.explanation}</p>
    </li>
  );
}

export function AuditResults({ report }: { report: CodecCardAuditReport }) {
  const { capture, summary, authority_read_state: state } = report;
  const tone =
    !state.ok || summary.mismatches
      ? "warn"
      : summary.unverified || !summary.checked
        ? "neutral"
        : "done";
  return (
    <>
      <div role="status">
        <strong className={TONE[tone].text}>{resultLabel(report)}</strong>
        <p>
          {capture.cards.length} {capture.cards.length === 1 ? "card" : "cards"} in the full roster,
          including hidden cards. {summary.checked} local{" "}
          {summary.checked === 1 ? "session" : "sessions"} checked.
        </p>
        {!state.ok && <p>{state.reason}</p>}
      </div>
      <dl className={styles.values}>
        <dt>Scene built</dt>
        <dd>
          <time dateTime={capture.scene_generated_at}>
            {formatTime(capture.scene_generated_at)}
          </time>
        </dd>
        <dt>Captured</dt>
        <dd>
          <time dateTime={capture.captured_at}>{formatTime(capture.captured_at)}</time>
        </dd>
        <dt>Checked</dt>
        <dd>
          <time dateTime={report.checked_at}>{formatTime(report.checked_at)}</time>
        </dd>
      </dl>
      {report.findings.length > 0 && (
        // Current hover cards and controls can refer to a different session in historical reports.
        <AgentChipProvider summaries={{}}>
          <ul>
            {report.findings.map((finding, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: a saved report is immutable and duplicate cards can produce identical findings.
              <Finding key={`${capture.captured_at}-${index}`} finding={finding} />
            ))}
          </ul>
        </AgentChipProvider>
      )}
    </>
  );
}

export function CodecCardAudit({ scene }: { scene: CodecScene }) {
  const [reports, setReports] = useState<CodecCardAuditReport[]>([]);
  const [selected, setSelected] = useState(0);
  const [open, setOpen] = useState(false);
  const [running, setRunning] = useState(false);
  const [failure, setFailure] = useState<{ message: string; capture: CodecCardCapture } | null>(
    null,
  );
  const [storageFailed, setStorageFailed] = useState(false);
  const request = useRef<AbortController | null>(null);
  const dialog = useRef<HTMLDialogElement | null>(null);

  useEffect(() => {
    try {
      const saved: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "[]");
      setReports(codecCardAuditHistory(saved));
    } catch {
      // Browsers may disable storage; current comparisons still work.
    }
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, []);

  function showDialog() {
    setOpen(true);
    setFailure(null);
    dialog.current?.showModal();
  }

  async function compare(capture: CodecCardCapture): Promise<void> {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setRunning(true);
    showDialog();
    const timeout = setTimeout(() => controller.abort(), 20_000);
    try {
      const response = await fetch("/api/codec-audit", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(capture),
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`Comparison failed (${response.status})`);
      const report: unknown = await response.json();
      controller.signal.throwIfAborted();
      if (
        !isCodecCardAuditReport(report) ||
        JSON.stringify(report.capture) !== JSON.stringify(capture)
      ) {
        throw new Error("Comparison returned an invalid report");
      }
      const next = [report, ...reports].slice(0, HISTORY_LIMIT);
      setReports(next);
      setSelected(0);
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
        setStorageFailed(false);
      } catch {
        setStorageFailed(true);
      }
    } catch (error) {
      if (request.current !== controller) return;
      const message = controller.signal.aborted
        ? "Comparison timed out."
        : error instanceof Error
          ? error.message
          : "Comparison failed.";
      setFailure({ message, capture });
    } finally {
      clearTimeout(timeout);
      if (request.current === controller) {
        request.current = null;
        setRunning(false);
      }
    }
  }

  const report = reports[selected];
  return (
    <section className={styles.controls} aria-label="Codec card snapshots">
      <button
        type="button"
        aria-haspopup="dialog"
        onClick={() => void compare(captureCodecCards(scene, new Date().toISOString()))}
        className={styles.button}
      >
        <Camera aria-hidden size={14} /> Snapshot and compare cards
      </button>
      {reports.length > 0 && (
        <button
          type="button"
          aria-haspopup="dialog"
          aria-label={`View snapshots (${reports.length})`}
          onClick={showDialog}
          className={styles.button}
        >
          <History aria-hidden size={14} /> {reports.length}
        </button>
      )}
      <dialog
        ref={dialog}
        data-codec-card-audit
        className={styles.dialog}
        aria-labelledby="codec-audit-title"
        onClose={() => {
          request.current?.abort();
          request.current = null;
          setRunning(false);
          setOpen(false);
        }}
      >
        <header className={styles.heading}>
          <h2 id="codec-audit-title">Card snapshot comparison</h2>
          <button
            className={styles.button}
            type="button"
            onClick={() => dialog.current?.close()}
            aria-label="Close card comparison"
          >
            <X aria-hidden size={16} />
          </button>
        </header>
        {open && (
          <div className={styles.body}>
            {running ? (
              <p role="status">Comparing the full roster, including hidden cards…</p>
            ) : failure ? (
              <>
                <p role="alert" className={TONE.warn.text}>
                  {failure.message}
                </p>
                <p>
                  Snapshot from {formatTime(failure.capture.captured_at)}. Download it before
                  closing to keep it.
                </p>
                <div className={styles.row}>
                  <button
                    className={styles.button}
                    type="button"
                    onClick={() => void compare(failure.capture)}
                  >
                    Retry this snapshot
                  </button>
                  <button
                    className={styles.button}
                    type="button"
                    onClick={() => download(failure.capture)}
                  >
                    Download snapshot JSON
                  </button>
                </div>
              </>
            ) : (
              report && (
                <>
                  <div className={styles.row}>
                    <label htmlFor="codec-audit-history">Snapshot</label>
                    <select
                      id="codec-audit-history"
                      value={selected}
                      onChange={(event) => setSelected(Number(event.target.value))}
                    >
                      {reports.map((item, index) => (
                        <option key={item.capture.captured_at} value={index}>
                          {formatTime(item.capture.captured_at)} · {resultLabel(item)}
                        </option>
                      ))}
                    </select>
                    <button
                      className={styles.button}
                      type="button"
                      onClick={() => download(report)}
                    >
                      <Download aria-hidden size={14} /> Download JSON
                    </button>
                  </div>
                  {storageFailed && (
                    <p role="alert" className={TONE.warn.text}>
                      Your browser could not save the history. Download new reports before leaving.
                    </p>
                  )}
                  <AuditResults report={report} />
                </>
              )
            )}
          </div>
        )}
      </dialog>
    </section>
  );
}
