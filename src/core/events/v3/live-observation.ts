/**
 * Privacy-bounded coordination observations accepted by live V3 emitters.
 *
 * This is a dependency-free shared contract so downstream mirrors can type
 * their emit surfaces without importing the authority implementation.
 */
export type LiveCoordinationObservationV3 =
  | {
      event_type: "coord.status_observed";
      status: string;
      subject?: string;
    }
  | {
      event_type: "coord.presence_changed";
      prior_state?: string;
      new_state: string;
      reason: string;
    }
  | {
      event_type: "coord.message_observed";
      message_id?: string;
      direction: "sent" | "received";
      body: string;
      subject?: string;
    }
  | {
      event_type: "council.state_changed";
      council_id: string;
      prior_state?: string;
      new_state: string;
      record: unknown;
    }
  | {
      event_type: "decision.state_changed";
      decision_id: string;
      prior_state?: string;
      new_state: string;
      record: unknown;
    };

/** Closed vocabulary shared by emitters, the semantic reader and the dashboard.
 * A syntactically valid ledger token alone isn't safe to repeat to a reader. */
export const COMMAND_ERROR_LABELS = Object.freeze({
  exit_status_only: "Only an exit code was reported",
  diagnostic_unrecognized: "Error details were not recognized",
  diagnostic_absent: "No error details were reported",
  unknown_option: "Unknown option",
  unknown_command: "Unknown command",
  missing_argument: "Required argument missing",
  missing_option: "Required option missing",
  invalid_argument: "Invalid argument",
  search_no_match: "Search found no matches",
  search_failed: "Search failed",
  command_not_found: "Command not found",
  file_not_found: "File or directory not found",
  resource_not_found: "Requested resource not found",
  permission_denied: "Permission denied",
  authentication_required: "Authentication required",
  rate_limited: "Request rate limit reached",
  request_timeout: "Request timed out",
  browser_text_wait_timeout: "Browser timed out waiting for matching text to disappear",
  browser_text_match_changed: "Browser wait timed out after the same text also matched a paragraph",
  connection_refused: "Connection refused",
  connection_lost: "Network connection interrupted",
  broken_pipe: "Output pipe closed unexpectedly",
  dns_error: "Host name could not be resolved",
  network_unreachable: "Network destination unreachable",
  invalid_certificate: "TLS certificate validation failed",
  address_in_use: "Network address already in use",
  storage_full: "No space left on device",
  read_only_filesystem: "File system is read-only",
  file_exists: "File already exists",
  not_directory: "A path component is not a directory",
  is_directory: "Expected a file but found a directory",
  module_not_found: "Required module not found",
  syntax_error: "Syntax error",
  type_error: "Unexpected value type",
  invalid_value: "Invalid value",
  name_error: "Undefined name",
  assertion_failed: "An assertion failed",
  browser_token_missing: "Browser extension connection token missing",
  browser_server_stopped: "Browser driver server is not running",
  browser_binding_stale: "Browser window or process changed",
  desktop_in_use: "Desktop in use by a person",
  computer_check_failed: "Computer health check failed",
  browser_script_unverified: "Browser guard could not verify the script",
  browser_action_refused: "Browser guard refused the action",
  document_timestamps_stale: "Document timestamps need updating",
  document_metadata_invalid: "Document metadata is invalid",
  expected_item_missing: "Expected item missing",
  firewall_blocked: "Firewall blocked access (HTTP 403)",
  query_unknown_name: "Query references an unknown name",
  query_filter_required: "Query requires a partition filter",
  python_key_error: "Python could not find a key",
  http_error: "HTTP request failed",
  http_server_error: "Server returned an HTTP 5xx error",
  request_invalid: "Server rejected the request as invalid",
  request_conflict: "Request conflicts with the current state",
  page_content_mismatch: "Expected text missing from page",
  page_status_mismatch: "Unexpected HTTP status",
  page_destination_mismatch: "Unexpected page destination",
  page_access_denied: "Page access denied",
  page_unexpected_login: "Page redirected to sign-in",
  page_bot_challenge: "Bot challenge blocked page check",
  page_timeout: "Page request timed out",
  page_transport_error: "Page request failed",
  page_redirect_limit: "Too many page redirects",
  page_document_redirect: "Page redirected before verification",
} as const);

export type CommandErrorClass = keyof typeof COMMAND_ERROR_LABELS;

export function isCommandErrorClass(value: unknown): value is CommandErrorClass {
  return typeof value === "string" && Object.hasOwn(COMMAND_ERROR_LABELS, value);
}

export function commandErrorLabel(value: unknown): string | undefined {
  return isCommandErrorClass(value) ? COMMAND_ERROR_LABELS[value] : undefined;
}

/** Exit 1 alone is also used for genuine errors, including failed searches. */
export function isBenignCommandMiss(errorClass: unknown, exitCode: unknown): boolean {
  return errorClass === "search_no_match" && exitCode === 1;
}
