/**
 * Keeps the reader's place when a live refresh fails.
 *
 * When the request behind `router.refresh()` fails (a dropped connection, a
 * server error, or a dashboard rebuilt since the page loaded), Next falls back
 * to `location.replace()` on the current URL. The browser treats that as a new
 * visit, so the page jumps to the top; if the server is down it also replaces
 * the page with a browser error. On a URL with a `#fragment` the same call
 * loads nothing at all, and the router never refreshes again.
 *
 * This recognises only that fallback, through the Navigation API. The page on
 * screen stays as it is until the live signal next hears from the server, and
 * then reloads, which browsers do without losing the scroll position. Browsers
 * without the Navigation API keep Next's own behaviour.
 *
 * It depends on how Next falls back, so run `bun run check:refresh-recovery`
 * after upgrading Next.
 */

/** The parts of the Navigation API's NavigateEvent used here; TypeScript's DOM types lack it. */
export interface PageNavigateEvent {
  readonly navigationType: string;
  readonly userInitiated: boolean;
  readonly cancelable: boolean;
  readonly destination: { readonly url: string; readonly sameDocument: boolean };
  preventDefault(): void;
}

export interface RefreshRecovery {
  /** Handle one `navigate` event. */
  navigating(event: PageNavigateEvent): void;
  /** Handle one `popstate` event. */
  historyChanged(event: { readonly state: unknown }): void;
  /** The server was just heard from, so a failed refresh can be retried. */
  serverAnswered(): void;
}

export function createRefreshRecovery(page: {
  currentUrl: () => string;
  reload: () => void;
}): RefreshRecovery {
  let failedUrl: string | null = null;
  let replacedInPlace = false;
  return {
    navigating(event) {
      const currentUrl = page.currentUrl();
      // A script replacing the page with itself. A link or form is
      // `userInitiated`, and the reload button is a `reload`.
      const replacesItself =
        event.navigationType === "replace" &&
        !event.userInitiated &&
        event.destination.url === currentUrl;
      replacedInPlace = replacesItself && event.destination.sameDocument;
      if (!replacesItself || replacedInPlace || !event.cancelable) return;
      event.preventDefault();
      failedUrl = currentUrl;
    },
    historyChanged({ state }) {
      // With a fragment, the fallback stays in the document and looks like the
      // history update Next makes after a good refresh. Only the fallback goes
      // on to fire `popstate`, with no state.
      if (replacedInPlace && state === null) failedUrl = page.currentUrl();
      replacedInPlace = false;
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
