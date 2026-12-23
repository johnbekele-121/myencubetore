import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterEach, beforeEach, vi } from "vitest";
import { stopAllRunWatchers } from "../state/runWatcher";
import { clearQueryCache, configureQueries } from "../state/useQuery";

// Tests never touch the network: any fetch a test did not mock (mockFetch / vi.stubGlobal) fails fast
// with a network-error shape instead of reaching a real socket.
beforeEach(() => {
  configureQueries({ retry: 0, backoffMs: 500 });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      throw new TypeError(`unmocked fetch in test: ${url}`);
    }),
  );
});

afterEach(() => {
  cleanup();
  stopAllRunWatchers();
  clearQueryCache();
  sessionStorage.clear();
  vi.unstubAllGlobals();
});
