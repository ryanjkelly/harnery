/**
 * Keeps the reader's place when a live refresh fails.
 *
 * When the request behind `router.refresh()` fails (a dropped connection, a
 * server error, or a dashboard rebuilt since the page loaded), Next falls back
 * to `location.replace()` on the current URL. The browser treats that as a new
 * visit, so the page jumps to the top; if the server is down it also replaces
 * the page with a browser error.
 *
 * This intercepts only that fallback, through the Navigation API. The page on
 * screen stays as it is until the live signal next hears from the server, and
 * then reloads, which browsers do without losing the scroll position. Browsers
 * without the Navigation API keep Next's own behaviour.
 */

/** The parts of the Navigation API's NavigateEvent used here; TypeScript's DOM types lack it. */
export interface PageNavigateEvent {
  readonly navigationType: string;
  readonly userInitiated: boolean;
  readonly cancelable: boolean;
  readonly destination: { readonly url: string; readonly sameDocument: boolean };
  preventDefault(): void;
}

/**
 * True for a script replacing the page with itself. A link or form is
 * `userInitiated`, the reload button is a `reload`, and the router's own
 * history updates stay in the `sameDocument`.
 */
export function isFailedRefresh(event: PageNavigateEvent, currentUrl: string): boolean {
  return (
    event.cancelable &&
    event.navigationType === "replace" &&
    !event.userInitiated &&
    !event.destination.sameDocument &&
    event.destination.url === currentUrl
  );
}

export interface RefreshRecovery {
  /** Handle one `navigate` event. */
  navigating(event: PageNavigateEvent): void;
  /** The server was just heard from, so a failed refresh can be retried. */
  serverAnswered(): void;
}

export function createRefreshRecovery(page: {
  currentUrl: () => string;
  reload: () => void;
}): RefreshRecovery {
  let failedUrl: string | null = null;
  return {
    navigating(event) {
      const currentUrl = page.currentUrl();
      if (!isFailedRefresh(event, currentUrl)) return;
      event.preventDefault();
      failedUrl = currentUrl;
    },
    serverAnswered() {
      if (failedUrl === null) return;
      // Opening another page in the meantime already replaced the stale view.
      const stillHere = failedUrl === page.currentUrl();
      failedUrl = null;
      if (stillHere) page.reload();
    },
  };
}
