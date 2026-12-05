import { expect, it } from "vitest";
import type { Page } from "playwright-core";
import { findQwenTab } from "../src/qwen/browser-backend.js";

function tab(url: string, name = "") {
  return { isClosed: () => false, url: () => url, evaluate: async () => name } as unknown as Page;
}

it("uses the tab the harness marked, not another chat.qwen.ai tab in the same Chrome", async () => {
  const other = tab("https://chat.qwen.ai/");
  const own = tab("https://chat.qwen.ai/c/abc", "qwen-web-harness");
  expect(await findQwenTab([other, own])).toBe(own);
  // Without a marked tab the first Qwen tab is used, as before.
  const first = tab("https://chat.qwen.ai/c/1");
  expect(await findQwenTab([tab("https://example.com/"), first, tab("https://chat.qwen.ai/c/2")])).toBe(first);
  expect(await findQwenTab([tab("https://example.com/")])).toBeUndefined();
});
