import { readFileSync, writeFileSync } from "node:fs";
import type { Command } from "commander";
import type { EmitContext } from "../commander.ts";
import { resolveBinName } from "../core/config.ts";
import { decodeTextBody, detectBinaryContent } from "../lib/http/content.ts";
import { htmlToMarkdown } from "../lib/readability/index.ts";

// Module-scoped emit assigned by registerReadCommand. Same pattern as cookies.ts:
// the runRead helper closes over this so the .action callback stays concise.
let emit: EmitContext;

/**
 * `harn read`: extract clean readable markdown from HTML.
 */
export function registerReadCommand(
  program: Command,
  emitParam: EmitContext,
  binName = resolveBinName(),
): void {
  emit = emitParam;
  program
    .command("read [html-file]")
    .description(
      `Extract clean readable markdown from HTML. Reads from file or stdin (use '-'). Pair with \`${binName} fetch\` or \`${binName} browse\` for scrape-to-markdown.`,
    )
    .option("-o, --output <file>", "Write markdown to file instead of stdout")
    .option("--url <url>", "Base URL: used to resolve relative links")
    .option(
      "--selector <css>",
      "Use this CSS selector instead of Readability (fallback when extraction misses content)",
    )
    .option("--raw", "Output cleaned HTML instead of markdown (debugging)")
    .option(
      "--query <terms>",
      "Return only the passages most relevant to these query terms within the character budget (default 4000 chars)",
    )
    .option(
      "--max-chars <n>",
      "Character budget (0 = disable; defaults to 100000, or 4000 when --query is set)",
    )
    .action(async (htmlFile: string | undefined, opts: ReadOpts) => {
      try {
        await runRead(htmlFile, opts);
      } catch (err: unknown) {
        if (err instanceof BinaryInputError) {
          emit.error({
            code: "binary_content",
            message: err.message,
            hint: "Open it with a tool for that format, or convert it to HTML or text first.",
          });
          process.exit(1);
        }
        const msg = err instanceof Error ? err.message : String(err);
        emit.error({ code: "read_error", message: msg });
        process.exit(1);
      }
    });
}

class BinaryInputError extends Error {}

interface ReadOpts {
  output?: string;
  url?: string;
  selector?: string;
  raw?: boolean;
  query?: string;
  maxChars?: string;
}

async function runRead(htmlFile: string | undefined, opts: ReadOpts): Promise<void> {
  if (opts.query && opts.raw) {
    throw new Error("--query cannot be combined with --raw.");
  }
  // Read bytes, not a UTF-8 string: the leading bytes identify binary input,
  // and an HTML <meta charset> may name a non-UTF-8 encoding.
  const bytes = new Uint8Array(
    htmlFile && htmlFile !== "-" ? readFileSync(htmlFile) : readFileSync(0),
  );
  const binary = detectBinaryContent(bytes);
  if (binary) {
    throw new BinaryInputError(
      `${htmlFile && htmlFile !== "-" ? htmlFile : "stdin"} is a ${binary.kind}; read converts only HTML.`,
    );
  }
  const input = decodeTextBody(bytes).text;
  const maxChars =
    opts.maxChars !== undefined ? Number.parseInt(opts.maxChars, 10) : opts.query ? 4_000 : 100_000;
  const result = await htmlToMarkdown(input, {
    url: opts.url,
    selector: opts.selector,
    raw: opts.raw,
    query: opts.query,
    maxChars,
  });

  if (opts.output) {
    writeFileSync(opts.output, result.output);
    emit.file(opts.output, { chars: result.output.length });
  } else {
    emit.text(result.output);
  }
}
