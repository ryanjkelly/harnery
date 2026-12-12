import { expect } from "bun:test";
import { execFileSync } from "node:child_process";
import { lstatSync } from "node:fs";

// POSIX modes are exact. On Windows stat synthesizes 0666 even on directories.
// Check that creations inherit permissions without adding grants. Inheritance
// alone cannot exclude a principal already allowed by the parent directory.
export function expectPathPermissions(...entries: [path: string, mode: 0o600 | 0o700][]): void {
  for (const [path, mode] of entries) {
    const stat = lstatSync(path);
    expect(mode === 0o700 ? stat.isDirectory() : stat.isFile()).toBe(true);
    if (process.platform !== "win32") expect(stat.mode & 0o777).toBe(mode);
  }
  if (process.platform !== "win32") return;

  // Pass paths as data, never as PowerShell source. Inspect all paths in one process.
  const script = `
    $ErrorActionPreference = "Stop"
    $sid = [System.Security.Principal.SecurityIdentifier]
    $checked = 0
    foreach ($path in (ConvertFrom-Json -InputObject $env:FIXTURE_PATHS)) {
      $acl = Get-Acl -LiteralPath $path
      if ($acl.AreAccessRulesProtected -or
          $acl.GetAccessRules($true, $false, $sid).Count -ne 0 -or
          $acl.GetAccessRules($false, $true, $sid).Count -eq 0) {
        throw "Expected inherited access rules only at $path"
      }
      $checked++
    }
    Write-Output $checked
  `;
  const count = execFileSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    {
      env: { ...process.env, FIXTURE_PATHS: JSON.stringify(entries.map(([path]) => path)) },
      windowsHide: true,
      encoding: "utf8",
      timeout: 10_000,
    },
  );
  expect(Number(count.trim())).toBe(entries.length);
}
