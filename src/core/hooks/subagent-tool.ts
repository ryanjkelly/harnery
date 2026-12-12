/** Subagent tools whose launch gets the reminder. */
const NATIVE_TOOLS = new Set(["Agent", "Task", "spawn_agent", "collaborationspawn_agent"]);
const DELEGATE_TOOLS = new Set([
  "mcp__t3-code__delegate_task",
  "mcp__t3_code__delegate_task",
  "mcp__t3_code_direct__delegate_task",
]);

export function isSubagentTool(toolName: string | undefined): boolean {
  return toolName != null && (NATIVE_TOOLS.has(toolName) || DELEGATE_TOOLS.has(toolName));
}

export function isDelegatedTool(toolName: string | undefined): boolean {
  return toolName != null && DELEGATE_TOOLS.has(toolName);
}
