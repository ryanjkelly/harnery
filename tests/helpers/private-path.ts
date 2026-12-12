import { expect } from "bun:test";
import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync } from "node:fs";

// POSIX modes are exact. On Windows stat synthesizes 0666 even on directories.
// Inspect the actual owner and every access rule, including inherited grants.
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
    $me = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
    $checked = 0
    foreach ($path in (ConvertFrom-Json -InputObject $env:FIXTURE_PATHS)) {
      $acl = Get-Acl -LiteralPath $path
      $rules = $acl.GetAccessRules($true, $true, $sid)
      if ($acl.GetOwner($sid) -ne $me -or $rules.Count -ne 1 -or
          $rules[0].IdentityReference -ne $me -or $rules[0].AccessControlType -ne "Allow" -or
          $rules[0].FileSystemRights -ne "FullControl") {
        throw "Expected owner-only access at $path"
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

/** Create a new synthetic parent. Never edit a pre-existing directory's rules. */
export function makeFixtureParent(path: string, shared: boolean): void {
  if (process.platform !== "win32") {
    mkdirSync(path, { mode: shared ? 0o755 : 0o700 });
    return;
  }
  const script = `
    $ErrorActionPreference = "Stop"
    $path = $env:FIXTURE_DIR
    if (Test-Path -LiteralPath $path) { throw "Fixture path already exists" }
    $me = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $acl = [Security.AccessControl.DirectorySecurity]::new()
    $acl.SetOwner($me)
    $acl.SetAccessRuleProtection($true, $false)
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
      $me, "FullControl", "ContainerInherit, ObjectInherit", "None", "Allow"))
    if ($env:SHARED_FIXTURE -eq "yes") {
      $group = [Security.Principal.SecurityIdentifier]::new("S-1-5-11")
      $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
        $group, "ReadAndExecute", "ContainerInherit, ObjectInherit", "None", "Allow"))
    }
    $dir = [IO.Directory]::CreateDirectory($path, $acl)
    if ($dir.GetAccessControl().Access.Count -ne $acl.Access.Count) { throw "Unexpected fixture ACL" }
  `;
  execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    env: { ...process.env, FIXTURE_DIR: path, SHARED_FIXTURE: shared ? "yes" : "no" },
    windowsHide: true,
    timeout: 10_000,
  });
}
