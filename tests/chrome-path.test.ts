import fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findChromeExecutable } from "../src/browser/broker.js";

describe("findChromeExecutable", () => {
  const platform = process.platform;
  const override = process.env.CHATRIG_CHROME_PATH;

  beforeEach(() => {
    delete process.env.CHATRIG_CHROME_PATH;
  });

  afterEach(() => {
    Object.defineProperty(process, "platform", { value: platform });
    if (override === undefined) delete process.env.CHATRIG_CHROME_PATH;
    else process.env.CHATRIG_CHROME_PATH = override;
    vi.restoreAllMocks();
  });

  it("finds Google Chrome on Linux before Playwright's Chromium", () => {
    Object.defineProperty(process, "platform", { value: "linux" });
    vi.spyOn(fs, "existsSync").mockImplementation(
      (p) => p === "/opt/google/chrome/chrome" || String(p).includes("ms-playwright"),
    );
    expect(findChromeExecutable()).toBe("/opt/google/chrome/chrome");
  });

  it("finds a distribution's Chromium on Linux", () => {
    Object.defineProperty(process, "platform", { value: "linux" });
    vi.spyOn(fs, "existsSync").mockImplementation((p) => p === "/usr/bin/chromium");
    expect(findChromeExecutable()).toBe("/usr/bin/chromium");
  });

  it("does not take a macOS path on Linux", () => {
    Object.defineProperty(process, "platform", { value: "linux" });
    vi.spyOn(fs, "existsSync").mockImplementation((p) => String(p).startsWith("/Applications/"));
    expect(() => findChromeExecutable()).toThrow(/Could not find Google Chrome/);
  });
});
