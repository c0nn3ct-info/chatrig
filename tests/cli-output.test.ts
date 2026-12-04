import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";

const BIN_PATH = path.resolve(import.meta.dirname, "../bin/qwen-web");
const run = promisify(execFile);

async function cli(args: string[]) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "qwen-cli-"));
  const { stdout } = await run(BIN_PATH, args, {
    cwd: home,
    env: { HOME: os.homedir(), PATH: "/usr/bin:/bin", QWEN_MOCK_BACKEND: "1", QWEN_HARNESS_HOME: home, XDG_CONFIG_HOME: home },
  });
  return stdout;
}

it("prints one JSON result for -p --output-format json", async () => {
  const result = JSON.parse(await cli(["-p", "hello there", "--output-format", "json"]));
  expect(result).toMatchObject({
    type: "result", stop_reason: "end_turn", text: "Mock response from qwen3.7-plus: hello there", chat_id: "mock-chat-1",
  });
});

it("streams NDJSON events ending with the result", async () => {
  const events = (await cli(["-p", "hello there", "--output-format", "stream-json"])).trim().split("\n").map((l) => JSON.parse(l));
  expect(events.map((e) => e.type)).toContain("text");
  expect(events.at(-1)).toMatchObject({ type: "result", text: "Mock response from qwen3.7-plus: hello there" });
});
