/**
 * Rule-based accessibility check for `browse --check-a11y`.
 *
 * Runs the bundled axe-core engine against the document or a scope with the
 * WCAG 2.x level A and AA rule tags. The result is a list of rule violations
 * grouped by rule, each with its impact and the offending elements. It is an
 * automated rule pass, not a complete accessibility audit: keyboard order,
 * focus traps, and reading sense still need a person or a scripted
 * interaction.
 */

export type A11yImpact = "minor" | "moderate" | "serious" | "critical";
export type A11yOutcome = "pass" | "fail" | "unknown";

export const A11Y_IMPACTS: readonly A11yImpact[] = ["minor", "moderate", "serious", "critical"];

/** WCAG rule tags evaluated by default. */
export const A11Y_DEFAULT_TAGS: readonly string[] = [
  "wcag2a",
  "wcag2aa",
  "wcag21a",
  "wcag21aa",
  "wcag22aa",
];

export interface A11yNode {
  target: string[];
  html: string;
  failureSummary: string | null;
  rect: { x: number; y: number; width: number; height: number } | null;
}

export interface A11yRuleFinding {
  id: string;
  impact: A11yImpact | null;
  help: string;
  helpUrl: string;
  tags: string[];
  /** Total elements that hit this rule; `nodes` may hold fewer. */
  nodeCount: number;
  nodes: A11yNode[];
}

export interface A11yResult {
  rule: "a11y";
  selector: string | null;
  found: boolean;
  /** `fail` when a violation meets `failImpact`; `unknown` when only needs-review items remain. */
  outcome: A11yOutcome;
  tags: string[];
  failImpact: A11yImpact;
  violations: A11yRuleFinding[];
  /** Rules the engine could not decide automatically (needs a human look). */
  incomplete: A11yRuleFinding[];
  passedRules: number;
  engineVersion: string | null;
}

export interface A11yCheckArgs {
  selector: string | null;
  tags: string[];
  disableRules: string[];
  failImpact: A11yImpact;
  maxNodesPerRule: number;
}

interface AxeNode {
  target?: unknown;
  html?: string;
  failureSummary?: string;
}

interface AxeRule {
  id: string;
  impact?: string | null;
  help?: string;
  helpUrl?: string;
  tags?: string[];
  nodes?: AxeNode[];
}

interface AxeRunResults {
  violations?: AxeRule[];
  incomplete?: AxeRule[];
  passes?: AxeRule[];
  testEngine?: { version?: string };
}

export function parseA11yImpact(value: string): A11yImpact {
  if ((A11Y_IMPACTS as readonly string[]).includes(value)) return value as A11yImpact;
  throw new Error(`--check-a11y-impact must be one of ${A11Y_IMPACTS.join(", ")} (got: ${value})`);
}

export function buildA11yCheck(): (args: A11yCheckArgs) => Promise<A11yResult> {
  return async ({ selector, tags, disableRules, failImpact, maxNodesPerRule }) => {
    const axe = (
      window as unknown as {
        axe?: { run: (context: unknown, options: unknown) => Promise<AxeRunResults> };
      }
    ).axe;
    if (!axe) throw new Error("Accessibility engine was not injected into the page");
    const context = selector ? document.querySelector(selector) : document;
    if (!context) {
      return {
        rule: "a11y",
        selector,
        found: false,
        outcome: "fail",
        tags,
        failImpact,
        violations: [],
        incomplete: [],
        passedRules: 0,
        engineVersion: null,
      };
    }
    const rules: Record<string, { enabled: boolean }> = {};
    for (const id of disableRules) rules[id] = { enabled: false };
    const results = await axe.run(context, {
      runOnly: { type: "tag", values: tags },
      rules,
      resultTypes: ["violations", "incomplete"],
    });

    const impacts = ["minor", "moderate", "serious", "critical"];
    const normalizeTarget = (target: unknown): string[] => {
      if (!Array.isArray(target)) return target == null ? [] : [String(target)];
      return target.map((part) =>
        Array.isArray(part) ? part.map(String).join(" >>> ") : String(part),
      );
    };
    const toFinding = (rule: AxeRule): A11yRuleFinding => {
      const nodes = (rule.nodes ?? []).slice(0, maxNodesPerRule).map((node) => {
        const target = normalizeTarget(node.target);
        let rect: A11yNode["rect"] = null;
        const first = target[0];
        if (first && !first.includes(" >>> ")) {
          try {
            const element = document.querySelector(first);
            if (element) {
              const r = element.getBoundingClientRect();
              rect = {
                x: r.x + window.scrollX,
                y: r.y + window.scrollY,
                width: r.width,
                height: r.height,
              };
            }
          } catch {
            rect = null;
          }
        }
        return {
          target,
          html: (node.html ?? "").slice(0, 300),
          failureSummary: node.failureSummary?.slice(0, 500) ?? null,
          rect,
        };
      });
      const impact =
        rule.impact && impacts.includes(rule.impact) ? (rule.impact as A11yImpact) : null;
      return {
        id: rule.id,
        impact,
        help: rule.help ?? "",
        helpUrl: rule.helpUrl ?? "",
        tags: rule.tags ?? [],
        nodeCount: rule.nodes?.length ?? 0,
        nodes,
      };
    };
    const byImpact = (a: A11yRuleFinding, b: A11yRuleFinding) =>
      impacts.indexOf(b.impact ?? "critical") - impacts.indexOf(a.impact ?? "critical");
    const violations = (results.violations ?? []).map(toFinding).sort(byImpact);
    const incomplete = (results.incomplete ?? []).map(toFinding).sort(byImpact);
    const threshold = impacts.indexOf(failImpact);
    // A violation with no reported impact still counts: unknown severity is not a pass.
    const failing = violations.some(
      (v) => v.impact === null || impacts.indexOf(v.impact) >= threshold,
    );
    return {
      rule: "a11y",
      selector,
      found: true,
      outcome: failing ? "fail" : incomplete.length > 0 ? "unknown" : "pass",
      tags,
      failImpact,
      violations,
      incomplete,
      passedRules: results.passes?.length ?? 0,
      engineVersion: results.testEngine?.version ?? null,
    };
  };
}
