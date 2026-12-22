// Process handles shared between globalSetup and globalTeardown (both run in the main Playwright process).
export interface Handles {
  platform: { stop: () => Promise<void> };
  mock: { close: () => Promise<void> };
  tmp: string;
}
const KEY = "__mye_e2e_handles__";
export const setHandles = (h: Handles): void => {
  (globalThis as Record<string, unknown>)[KEY] = h;
};
export const getHandles = (): Handles | undefined => (globalThis as Record<string, unknown>)[KEY] as Handles | undefined;
