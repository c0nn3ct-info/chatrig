import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { executeBuiltinTool } from "../src/agent/tools.js";

function tmp(prefix: string): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe.runIf(process.platform === "darwin")("sandbox (macOS Seatbelt)", () => {
  it("allows writes in the workspace and blocks them elsewhere", async () => {
    const cwd = tmp("qwen-sbx-");
    // The real home: the one tests run with is under the temporary folder, which the sandbox lets commands write.
    const outside = path.join(os.userInfo().homedir, `.qwen-sbx-probe-${process.pid}`);
    const res = await executeBuiltinTool("bash", { command: `touch inside.txt && touch ${outside}` }, cwd, undefined, { sandbox: "workspace" });
    expect(fs.existsSync(path.join(cwd, "inside.txt"))).toBe(true);
    expect(fs.existsSync(outside)).toBe(false);
    expect(res.ok).toBe(false);
    expect(res.output).toMatch(/not permitted/i);
  });

  it("blocks outbound network in workspace-offline", async () => {
    const cwd = tmp("qwen-sbx-net-");
    const res = await executeBuiltinTool("bash", { command: "curl -sS -m 5 https://example.com -o /dev/null" }, cwd, undefined, { sandbox: "workspace-offline" });
    expect(res.ok).toBe(false);
  });
});

describe("background jobs", () => {
  it("runs, reports incremental output and exit code, and can be stopped", async () => {
    const cwd = tmp("qwen-jobs-");
    const jobsDir = tmp("qwen-jobs-state-");
    const ctx = { jobsDir };
    const started = await executeBuiltinTool("bash", { command: "echo one; sleep 0.3; echo two", background: true }, cwd, undefined, ctx);
    const id = /job_[\w-]+/.exec(started.output)![0];
    await wait(800);
    const first = await executeBuiltinTool("bash_output", { id }, cwd, undefined, ctx);
    expect(first.output).toContain("exited with code 0");
    expect(first.output).toContain("one\ntwo");
    expect((await executeBuiltinTool("bash_output", { id }, cwd, undefined, ctx)).output).toContain("No new output.");

    const long = await executeBuiltinTool("bash", { command: "sleep 30", background: true }, cwd, undefined, ctx);
    const longId = /job_[\w-]+/.exec(long.output)![0];
    await wait(200);
    expect((await executeBuiltinTool("bash_output", {}, cwd, undefined, ctx)).output).toContain(`${longId} [running]`);
    expect((await executeBuiltinTool("bash_kill", { id: longId }, cwd, undefined, ctx)).output).toContain("Stopped");
    await wait(300);
    expect((await executeBuiltinTool("bash_output", { id: longId }, cwd, undefined, ctx)).output).not.toContain("is running");
  });
});
