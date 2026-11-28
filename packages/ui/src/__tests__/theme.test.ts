// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  applyThemeToDocument,
  parseThemePreference,
  subscribeSystemTheme
} from "../utils/theme.js";

describe("theme utilities", () => {
  const originalMatchMedia = window.matchMedia;

  afterEach(() => {
    window.matchMedia = originalMatchMedia;
    document.documentElement.classList.remove("dark");
  });

  it("normalizes stored preferences with fallback", () => {
    expect(parseThemePreference("light")).toBe("light");
    expect(parseThemePreference("dark")).toBe("dark");
    expect(parseThemePreference("system")).toBe("system");
    expect(parseThemePreference("unknown")).toBe("light");
    expect(parseThemePreference(null, "dark")).toBe("dark");
    expect(parseThemePreference(undefined, "system")).toBe("system");
  });

  it("toggles document dark class via applyThemeToDocument", () => {
    applyThemeToDocument("dark");
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    applyThemeToDocument("light");
    expect(document.documentElement.classList.contains("dark")).toBe(false);
  });

  it("subscribes to system color scheme changes and removes listener on cleanup", () => {
    let matches = false;
    let listener: (() => void) | null = null;
    const addEventListener = vi.fn((_event: string, cb: () => void) => {
      listener = cb;
    });
    const removeEventListener = vi.fn((_event: string, cb: () => void) => {
      if (listener === cb) listener = null;
    });

    window.matchMedia = vi.fn(() => ({
      get matches() {
        return matches;
      },
      media: "(prefers-color-scheme: dark)",
      onchange: null,
      addEventListener,
      removeEventListener,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn()
    })) as unknown as typeof window.matchMedia;

    const onChange = vi.fn();
    const unsubscribe = subscribeSystemTheme(onChange);

    expect(addEventListener).toHaveBeenCalledTimes(1);
    matches = true;
    (listener as (() => void) | null)?.();
    expect(onChange).toHaveBeenCalledWith("dark");

    matches = false;
    (listener as (() => void) | null)?.();
    expect(onChange).toHaveBeenCalledWith("light");

    unsubscribe();
    expect(removeEventListener).toHaveBeenCalledTimes(1);
    expect(listener).toBeNull();
  });
});
