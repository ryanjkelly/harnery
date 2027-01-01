import { spawn } from "node:child_process";
import { existsSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Shares reading only, so nothing may replace the file while it is open. The
// release comes through a marker file because the code under test blocks.
const HOLD = `
$ErrorActionPreference = 'Stop'
$held = [IO.File]::Open($env:LOCK_PATH, 'Open', 'Read', 'Read')
[IO.File]::WriteAllText("$env:LOCK_PATH.held", '')
$limit = [DateTime]::UtcNow.AddSeconds(30)
while (-not [IO.File]::Exists("$env:LOCK_PATH.release") -and [DateTime]::UtcNow -lt $limit) {
  Start-Sleep -Milliseconds 20
}
Start-Sleep -Milliseconds 300
$held.Close()
`;

/** Throw unless Windows refuses a plain rename onto `path` right now. Call it
 * before `releaseSoon`, so a test cannot pass because the lock was never held. */
export function assertPlainRenameRefused(path: string): void {
  const probe = `${path}.probe`;
  writeFileSync(probe, "probe");
  try {
    renameSync(probe, path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "EACCES" || code === "EBUSY") return;
    throw error;
  } finally {
    rmSync(probe, { force: true });
  }
  throw new Error(`a plain rename replaced ${path}, so nothing was holding it`);
}

/** Hold `path` open in a second Windows process, as a scanner or reader does.
 * `releaseSoon` lets go about 300ms later; `stop` ends the holder. */
export async function holdWindowsFile(
  path: string,
): Promise<{ releaseSoon: () => void; stop: () => Promise<void> }> {
  const child = spawn(
    join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-Command", HOLD],
    { env: { ...process.env, LOCK_PATH: path }, stdio: "ignore", windowsHide: true },
  );
  const exited = new Promise<void>((done) => {
    child.once("exit", () => done());
    child.once("error", () => done());
  });
  const stop = async () => {
    child.kill();
    await exited;
  };
  const limit = Date.now() + 20_000;
  while (!existsSync(`${path}.held`)) {
    if (child.exitCode !== null || Date.now() > limit) {
      await stop();
      throw new Error(`no process could hold ${path} open`);
    }
    await new Promise((done) => setTimeout(done, 20));
  }
  return { releaseSoon: () => writeFileSync(`${path}.release`, ""), stop };
}
