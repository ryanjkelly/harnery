import { describe, expect, test } from "bun:test";

import { createRefreshRecovery, type PageNavigateEvent } from "./refresh-recovery";

const USAGE = "http://localhost:4276/usage";

/** Next's fallback for a failed refresh: `location.replace()` on the same URL. */
function navigate(
  overrides: Partial<Omit<PageNavigateEvent, "preventDefault">> = {},
): PageNavigateEvent & { prevented: boolean } {
  return {
    navigationType: "replace",
    userInitiated: false,
    cancelable: true,
    destination: { url: USAGE, sameDocument: false },
    ...overrides,
    prevented: false,
    preventDefault() {
      this.prevented = true;
    },
  };
}

function setup() {
  const page = { url: USAGE, reloads: 0 };
  const recovery = createRefreshRecovery({
    currentUrl: () => page.url,
    reload: () => {
      page.reloads += 1;
    },
  });
  return { page, recovery };
}

describe("refresh recovery", () => {
  test("a failed refresh keeps the page until the server answers, then reloads once", () => {
    const { page, recovery } = setup();
    const event = navigate();
    recovery.navigating(event);
    expect(event.prevented).toBe(true);
    expect(page.reloads).toBe(0);

    recovery.serverAnswered();
    recovery.serverAnswered();
    expect(page.reloads).toBe(1);
  });

  test("a healthy page never reloads on server activity", () => {
    const { page, recovery } = setup();
    recovery.serverAnswered();
    expect(page.reloads).toBe(0);
  });

  test("leaves every other navigation alone", () => {
    const others = {
      link: navigate({ navigationType: "push", userInitiated: true }),
      reloadButton: navigate({ navigationType: "reload" }),
      clickedReplace: navigate({ userInitiated: true }),
      routerHistoryUpdate: navigate({ destination: { url: USAGE, sameDocument: true } }),
      otherPage: navigate({
        destination: { url: "http://localhost:4276/servers", sameDocument: false },
      }),
      uncancelable: navigate({ cancelable: false }),
    };
    for (const [name, event] of Object.entries(others)) {
      const { page, recovery } = setup();
      recovery.navigating(event);
      recovery.serverAnswered();
      expect([name, event.prevented, page.reloads]).toEqual([name, false, 0]);
    }
  });

  test("does not reload a page opened after the failure", () => {
    const { page, recovery } = setup();
    recovery.navigating(navigate());
    page.url = "http://localhost:4276/servers";
    recovery.serverAnswered();
    expect(page.reloads).toBe(0);
  });
});
