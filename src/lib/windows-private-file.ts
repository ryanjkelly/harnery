import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

// Node's mode and chmod cannot set a Windows DACL. The .NET Framework
// constructors accept it at creation, so no file ever contains private bytes
// while inheriting a parent grant. Never change an existing object's ACL.
const CREATE_PRIVATE = `
# The child has a minimal environment. Even Write-Output can need module discovery.
$PSModuleAutoLoadingPreference = "None"
$ErrorActionPreference = "Stop"
$path = $env:PRIVATE_PATH
$me = [Security.Principal.WindowsIdentity]::GetCurrent().User
$sid = [Security.Principal.SecurityIdentifier]
$directory = $env:PRIVATE_KIND -eq "directory"
if ($directory) {
  $security = [Security.AccessControl.DirectorySecurity]::new()
  $inherit = "ContainerInherit, ObjectInherit"
} else {
  $security = [Security.AccessControl.FileSecurity]::new()
  $inherit = "None"
}
$security.SetOwner($me)
$security.SetAccessRuleProtection($true, $false)
$security.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
  $me, "FullControl", $inherit, "None", "Allow"))

function Assert-Private($acl) {
  $rules = $acl.GetAccessRules($true, $true, $sid)
  if (!$acl.AreAccessRulesProtected -or $acl.GetOwner($sid) -ne $me -or
      $rules.Count -ne 1 -or $rules[0].IdentityReference -ne $me -or
      $rules[0].IsInherited -or $rules[0].AccessControlType -ne "Allow" -or
      $rules[0].FileSystemRights -ne "FullControl" -or
      $rules[0].InheritanceFlags -ne $inherit -or $rules[0].PropagationFlags -ne "None") {
    throw "Could not establish owner-only access"
  }
}

function New-PrivateDirectory($path) {
  $dir = [IO.Directory]::CreateDirectory($path, $security)
  if ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Refusing reparse point" }
  Assert-Private $dir.GetAccessControl()
}

if ($directory) {
  New-PrivateDirectory $path
  if ($env:PRIVATE_DESTINATION) {
    $child = $path
    foreach ($name in $env:PRIVATE_CHILDREN.Split([char]10)) {
      $child = [IO.Path]::Combine($child, $name)
      New-PrivateDirectory $child
    }
    # Move fails if the destination exists. CreateDirectory alone would adopt it.
    [IO.Directory]::Move($path, $env:PRIVATE_DESTINATION)
  }
} else {
  # Check input length before reserving the name. Never delete a path on a failed create.
  $data = [IO.MemoryStream]::new()
  [Console]::OpenStandardInput().CopyTo($data)
  if ($data.Length -ne [long]$env:PRIVATE_LENGTH) { throw "Incomplete input" }
  try {
    $stream = [IO.FileStream]::new($path, "CreateNew",
      [Security.AccessControl.FileSystemRights]::FullControl, "None", 4096, "None", $security)
  } catch {
    if ([IO.File]::Exists($path)) { exit 17 }
    throw
  }
  try {
    Assert-Private $stream.GetAccessControl()
    $data.WriteTo($stream)
    $stream.Flush($true)
    if ($stream.Length -ne $data.Length) { throw "Incomplete write" }
  } catch {
    # Truncate only the handle that CreateNew returned, never a replacement path.
    $stream.SetLength(0)
    throw
  } finally {
    $stream.Dispose()
  }
}
[Console]::Out.WriteLine("private")
`;

/** Without bytes, create or verify a private directory. Files are always new. */
export function createPrivateWindowsPath(path: string, bytes?: Buffer): void {
  createPrivatePath(path, bytes);
}

/** Install a fresh directory and its nested folders under a verified private parent. */
export function createPrivateWindowsTree(path: string, children: string[]): void {
  if (!children.length || children.some((name) => !/^[\w.-]+$/.test(name) || /^\.+$/.test(name))) {
    throw new Error("Expected nested folder names");
  }
  // Only the empty staging container can inherit a group owner on elevated Windows.
  // Create each real directory with an explicit owner before moving the tree into place.
  const stage = mkdtempSync(join(dirname(path), ".create-"));
  try {
    createPrivatePath(join(stage, "root"), undefined, { destination: resolve(path), children });
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

function createPrivatePath(
  path: string,
  bytes?: Buffer,
  tree?: { destination: string; children: string[] },
): void {
  const root = process.env.SystemRoot;
  if (process.platform !== "win32" || !root) throw new Error("Windows system root unavailable");
  const env: Record<string, string> = {
    SystemRoot: root,
    PRIVATE_PATH: resolve(path),
    PRIVATE_KIND: bytes ? "file" : "directory",
    PRIVATE_LENGTH: String(bytes?.length ?? 0),
  };
  if (tree) {
    env.PRIVATE_DESTINATION = tree.destination;
    env.PRIVATE_CHILDREN = tree.children.join("\n");
  }
  const result = spawnSync(
    join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-Command", CREATE_PRIVATE],
    {
      windowsHide: true,
      timeout: 15_000,
      // Host apps may require extra ProcessEnv fields that this child must not inherit.
      env: env as NodeJS.ProcessEnv,
      input: bytes ?? Buffer.alloc(0),
    },
  );
  if (result.status === 17) {
    throw Object.assign(new Error(`EEXIST: file already exists, '${path}'`), { code: "EEXIST" });
  }
  if (result.status !== 0 || result.stdout?.toString().trim() !== "private") {
    const remedy = bytes
      ? "Use a writable folder that supports Windows access rules."
      : "Use a new private folder owned by the current user. Existing permissions were left unchanged.";
    throw new Error(`Could not establish owner-only Windows access at ${path}. ${remedy}`);
  }
}
