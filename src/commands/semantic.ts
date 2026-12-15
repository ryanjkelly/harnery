import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import type { Command } from "commander";
import type { EmitContext, HarneryProgramContext } from "../commander.ts";
import {
  acquireSemanticServiceLease,
  createSemanticAdapters,
  discoverSemanticReaders,
  inspectSemanticDocument,
  prepareSemanticReviewStudy,
  readSemanticManifest,
  readSemanticServiceStatus,
  readSemanticSoakReport,
  requestSemanticServiceStop,
  runSemanticOnce,
  runSemanticServiceDaemon,
  semanticFallbackReaders,
  semanticPaths,
  spawnSemanticService,
  storeSemanticReviewSubmission,
} from "../core/semantic/index.ts";
import { relaunchSemanticService } from "../core/semantic/service.ts";

export function registerSemanticCommand(
  program: Command,
  emit: EmitContext,
  context?: HarneryProgramContext,
): void {
  const semantic = program
    .command("semantic")
    .description("Build and inspect evidence-cited semantic readings of active V3 generations");

  semantic
    .command("once")
    .description("Run one bounded semantic pass with the preferred and approved backup readers")
    .option("--root <path>", "Explicit coordination root")
    .option(
      "--calls-per-hour <count>",
      "Lower the adaptive rolling-hour ceiling (maximum 240)",
      integer,
    )
    .action(async (options: { root?: string; callsPerHour?: number }) => {
      try {
        const root = resolve(options.root ?? coordRoot(context));
        const release = acquireSemanticServiceLease(root);
        try {
          emit.data(await runSemanticOnce({ coordRoot: root, callsPerHour: options.callsPerHour }));
        } finally {
          release();
        }
      } catch (error) {
        emitFailure(emit, "semantic_once_failed", error);
      }
    });

  const service = semantic
    .command("service")
    .description("Run semantic reading as a singleton service");

  service
    .command("start")
    .description("Start or resume the detached per-root semantic reader service")
    .option("--root <path>", "Explicit coordination root")
    .option(
      "--calls-per-hour <count>",
      "Lower the adaptive rolling-hour ceiling (maximum 240)",
      integer,
    )
    .action(async (options: { root?: string; callsPerHour?: number }) => {
      try {
        emit.data(
          await spawnSemanticService(resolve(options.root ?? coordRoot(context)), {
            callsPerHour: options.callsPerHour,
          }),
        );
      } catch (error) {
        emitFailure(emit, "semantic_service_start_failed", error);
      }
    });

  service
    .command("status")
    .description("Show reader liveness, rolling calls, token usage, routes, and pending work")
    .option("--root <path>", "Explicit coordination root")
    .action((options: { root?: string }) => {
      try {
        emit.data(readSemanticServiceStatus(resolve(options.root ?? coordRoot(context))));
      } catch (error) {
        emitFailure(emit, "semantic_service_status_failed", error);
      }
    });

  service
    .command("stop")
    .description("Request a graceful stop after the current model call")
    .option("--root <path>", "Explicit coordination root")
    .action(async (options: { root?: string }) => {
      try {
        const root = resolve(options.root ?? coordRoot(context));
        let status = requestSemanticServiceStop(root);
        const deadline = Date.now() + 5_000;
        while (status.running && Date.now() < deadline) {
          await new Promise((done) => setTimeout(done, 50));
          status = readSemanticServiceStatus(root);
        }
        emit.data(status);
      } catch (error) {
        emitFailure(emit, "semantic_service_stop_failed", error);
      }
    });

  service
    .command("daemon", { hidden: true })
    .description("Internal detached semantic service entrypoint")
    .option("--root <path>", "Explicit coordination root")
    .option(
      "--calls-per-hour <count>",
      "Lower the adaptive rolling-hour ceiling (maximum 240)",
      integer,
    )
    .option("--keep-pause", "Exit instead of clearing an operator pause (automatic starts)")
    .action(async (options: { root?: string; callsPerHour?: number; keepPause?: boolean }) => {
      try {
        const root = resolve(options.root ?? coordRoot(context));
        emit.data(
          await runSemanticServiceDaemon({
            coordRoot: root,
            callsPerHour: options.callsPerHour,
            keepPause: options.keepPause,
            // After a code change, hand over to a daemon running the new code.
            relaunch: () => relaunchSemanticService(root, { callsPerHour: options.callsPerHour }),
          }),
        );
      } catch (error) {
        emitFailure(emit, "semantic_service_daemon_failed", error);
      }
    });

  semantic
    .command("inspect")
    .description("Inspect one generation or instance semantic document")
    .argument("<instance-or-generation>")
    .option("--root <path>", "Explicit coordination root")
    .action((instanceOrGeneration: string, options: { root?: string }) => {
      try {
        const document = inspectSemanticDocument(
          resolve(options.root ?? coordRoot(context)),
          instanceOrGeneration,
        );
        if (!document) throw new Error(`no semantic document for ${instanceOrGeneration}`);
        emit.data(document);
      } catch (error) {
        emitFailure(emit, "semantic_inspect_failed", error);
      }
    });

  semantic
    .command("soak")
    .description("Summarize recent reader outcomes, controlled cues, stability, and token usage")
    .option("--root <path>", "Explicit coordination root")
    .option("--minutes <count>", "Lookback window in whole minutes", integer)
    .action((options: { root?: string; minutes?: number }) => {
      try {
        emit.data(
          readSemanticSoakReport(resolve(options.root ?? coordRoot(context)), {
            ...(options.minutes !== undefined ? { minutes: options.minutes } : {}),
          }),
        );
      } catch (error) {
        emitFailure(emit, "semantic_soak_failed", error);
      }
    });

  const review = semantic
    .command("review")
    .description("Prepare and record a local human review of accepted semantic readings");

  review
    .command("prepare")
    .description("Capture current accepted readings and return the next bounded review set")
    .option("--root <path>", "Explicit coordination root")
    .option("--limit <count>", "Maximum candidates in this review set", integer)
    .action((options: { root?: string; limit?: number }) => {
      try {
        emit.data(
          prepareSemanticReviewStudy(resolve(options.root ?? coordRoot(context)), {
            ...(options.limit !== undefined ? { limit: options.limit } : {}),
          }),
        );
      } catch (error) {
        emitFailure(emit, "semantic_review_prepare_failed", error);
      }
    });

  review
    .command("submit")
    .description("Validate one frozen review set and store its controlled-label receipt")
    .requiredOption("--file <path>", "JSON submission file")
    .option("--root <path>", "Explicit coordination root")
    .action((options: { file: string; root?: string }) => {
      try {
        const file = resolve(options.file);
        const size = statSync(file).size;
        if (size <= 0 || size > 128 * 1024) {
          throw new Error("semantic review submission has invalid size");
        }
        emit.data(
          storeSemanticReviewSubmission(
            resolve(options.root ?? coordRoot(context)),
            JSON.parse(readFileSync(file, "utf8")),
          ),
        );
      } catch (error) {
        emitFailure(emit, "semantic_review_submit_failed", error);
      }
    });

  semantic
    .command("doctor")
    .description("Inspect semantic reader availability without making a model request")
    .option("--root <path>", "Explicit coordination root")
    .action((options: { root?: string }) => {
      try {
        const root = resolve(options.root ?? coordRoot(context));
        emit.data({
          schema_version: 1,
          root,
          storage: semanticPaths(root).root,
          fallback_readers: semanticFallbackReaders(root),
          readers: discoverSemanticReaders(createSemanticAdapters(root)),
          manifest: readManifestSafe(root),
        });
      } catch (error) {
        emitFailure(emit, "semantic_doctor_failed", error);
      }
    });
}

function coordRoot(context: HarneryProgramContext | undefined): string {
  return resolve(
    context?.resolveCoordRoot?.() ??
      context?.repoRoot ??
      process.env.HARNERY_COORD_ROOT ??
      process.cwd(),
  );
}

function integer(value: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1)
    throw new Error("count must be a positive integer");
  return parsed;
}

function readManifestSafe(root: string) {
  try {
    return readSemanticManifest(root);
  } catch {
    return undefined;
  }
}

function emitFailure(emit: EmitContext, code: string, error: unknown): never {
  emit.error({ code, message: error instanceof Error ? error.message : String(error) });
  throw error;
}
