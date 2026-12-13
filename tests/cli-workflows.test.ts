import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

const binary = path.resolve(import.meta.dirname, "../dist/cli.js");

function cli(args: string[], input = "", env: NodeJS.ProcessEnv = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "chatrig-cli-"));
  try {
    return spawnSync(process.execPath, [binary, ...args], {
      encoding: "utf8", input, cwd: home, timeout: 15000,
      env: { HOME: home, PATH: "/usr/bin:/bin", CHATRIG_MOCK_BACKEND: "1", CHATRIG_HOME: home, XDG_CONFIG_HOME: home, ...env },
    });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

it("shows a focused start page without sending stdin to a service", () => {
  const run = cli([], "unrelated data");
  expect(run.status).toBe(0);
  expect(run.stdout).toContain("login claude --ssh");
  expect(run.stdout).not.toContain("unrelated data");
});

it("suggests corrections for misspelled commands", () => {
  const run = cli(["statuz"]);
  expect(run.status).toBe(1);
  expect(run.stderr).toContain("Did you mean status");
});

it("rejects unattended remote login before creating any secrets", () => {
  const run = cli(["login", "claude", "--remote"]);
  expect(run.status).toBe(1);
  expect(run.stderr).toContain("ssh -t");
  expect(run.stderr).not.toContain("password:");
});

it.each([["-p", "-"], ["run", "Summarize", "-"]])("reads piped UTF-8 with %s and writes one JSON value", (...args) => {
  const run = cli([...args, "--output-format", "json"], "много\nстрок\r\n");
  expect(run.status).toBe(0);
  expect(JSON.parse(run.stdout).text).toContain("строк");
});

it("refuses empty input before running a partial prompt", () => {
  const run = cli(["run", "Review", "-"], " \n");
  expect(run.status).toBe(1);
  expect(run.stderr).toMatch(/empty/);
  expect(run.stdout).toBe("");
});

it("keeps options after -- in the prompt", () => {
  expect(cli(["run", "--", "Explain", "--account", "work"]).stdout).toContain("Explain --account work");
});

it("keeps chat commands out of the model and stops on /exit", () => {
  const run = cli(["chat", "--mode", "plan"], "/mode\nfirst\n/model qwen4-max\nsecond\n/new\n/exit\nignored\n");
  expect(run.status).toBe(0);
  expect(run.stderr).toContain("Mode: plan");
  expect(run.stdout.trim().split("\n")).toEqual(["Mock response from qwen3.7-plus: first", "Mock response from qwen4-max: second"]);
});

it("returns separate comparison answers in argument order", () => {
  const run = cli(["compare", "-m", "claude,qwen,gemini-auto", "--json", "-"], "compare me");
  expect(run.status).toBe(0);
  expect(JSON.parse(run.stdout).map((entry: { service: string }) => entry.service)).toEqual(["claude", "qwen", "gemini"]);
});

it("requires an explicit list of distinct models for comparisons", () => {
  const run = cli(["compare", "-m", "qwen,qwen3.7-plus", "test"]);
  expect(run.status).toBe(1);
  expect(run.stderr).toContain("distinct models");
});

it("checks one service offline without revealing the CDP address or guessing a sign-in", () => {
  const run = cli(["doctor", "gpt", "--account", "work", "--offline", "--json"], "", {
    CHATRIG_MOCK_BACKEND: "0", CHATRIG_CDP_URL: "wss://internal.invalid/secret-placeholder",
  });
  expect(run.status).toBe(0);
  expect(JSON.parse(run.stdout).services).toMatchObject([{ service: "chatgpt", account: "work", auth: "unknown", chrome: "unchecked" }]);
  expect(run.stdout + run.stderr).not.toContain("secret-placeholder");
});

it("accepts a service filter for cached models", () => {
  const run = cli(["models", "claude", "--offline", "--json"]);
  expect(JSON.parse(run.stdout)[0].id).toMatch(/^claude-/);
});
