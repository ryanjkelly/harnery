import { type Command, Help } from "commander";

/**
 * Configure a compact multi-column root `--help` index for standalone `harn`
 * while keeping every subcommand's `--help` unchanged and preserving full root
 * descriptions via `harn --help --all` or `HARNERY_HELP_ALL=1`.
 */
export function configureCompactRootHelp(
  program: Command,
  argv: readonly string[] = process.argv.slice(2),
): void {
  const defaultFormatHelp = Help.prototype.formatHelp;
  const bin = program.name() || "harn";
  program.configureHelp({
    formatHelp(cmd, helper) {
      const wantAll = process.env.HARNERY_HELP_ALL === "1" || argv.includes("--all");
      if (cmd !== program || wantAll) {
        return defaultFormatHelp.call(this, cmd, helper);
      }
      const lines: string[] = [
        `Usage: ${helper.commandUsage(cmd)}`,
        "",
        helper.commandDescription(cmd),
        "",
        "Discover commands:",
        `  ${bin} <command> --help     Full usage and options for one command`,
        `  ${bin} --help --all         Full descriptions for all top-level commands`,
      ];
      const opts = helper.visibleOptions(cmd);
      if (opts.length > 0) {
        const termWidth = Math.max(...opts.map((o) => helper.optionTerm(o).length));
        lines.push("", "Options:");
        for (const o of opts) {
          lines.push(
            `  ${helper.optionTerm(o).padEnd(termWidth + 2)}${helper.optionDescription(o)}`,
          );
        }
      }
      const names = helper
        .visibleCommands(cmd)
        .map((c) => c.name())
        .sort((a, b) => a.localeCompare(b));
      lines.push(
        "",
        `Commands (${names.length} — run \`${bin} <cmd> --help\` or \`${bin} --help --all\`):`,
      );
      const colWidth = Math.max(16, ...names.map((n) => n.length)) + 2;
      const cols = Math.max(1, Math.floor(96 / colWidth));
      for (let i = 0; i < names.length; i += cols) {
        const row = names.slice(i, i + cols);
        lines.push(
          "  " +
            row
              .map((name, idx) => (idx === row.length - 1 ? name : name.padEnd(colWidth)))
              .join(""),
        );
      }
      return `${lines.join("\n")}\n`;
    },
  });
}
