import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, expect, it } from "vitest";
import { htmlToText } from "../src/agent/web-fetch.js";
import { executeBuiltinTool } from "../src/agent/tools.js";
import { AgentSession } from "../src/agent/session.js";
import { MockQwenBackend } from "../src/qwen/protocol.js";

let server: http.Server;
let base = "";
beforeAll(async () => {
  server = http.createServer((req, res) => {
    if (req.url === "/doc") {
      res.setHeader("content-type", "text/html");
      res.end(`<html><head><title>Docs</title><script>var x=1</script></head><body><h1>Install</h1>
        <p>Run <b>npm i</b> &amp; start.</p><ul><li>one</li><li>two</li></ul><a href="/next">Next page</a>
        <p>${"filler text ".repeat(200)}</p></body></html>`);
    } else if (req.url === "/missing") {
      res.statusCode = 404;
      res.end("nope");
    } else {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());

it("converts HTML to readable text with headings, lists and absolute links", () => {
  const { title, text } = htmlToText("<title>T</title><h2>A &lt;b&gt;</h2><li>x</li><a href='/y'>Y</a>", "https://e.x/p");
  expect(title).toBe("T");
  expect(text).toContain("## A <b>");
  expect(text).toContain("- x");
  expect(text).toContain("Y (https://e.x/y)");
});

it("fetches pages, paginates long text and reports HTTP errors", async () => {
  const page = await executeBuiltinTool("web_fetch", { url: `${base}/doc` }, process.cwd());
  expect(page.ok).toBe(true);
  expect(page.output).toContain("# Docs");
  expect(page.output).toContain("# Install");
  expect(page.output).toContain("Run npm i & start.");
  expect(page.output).toContain(`Next page (${base}/next)`);
  expect(page.output).not.toContain("var x");

  const short = await executeBuiltinTool("web_fetch", { url: `${base}/doc`, max_chars: 1000 }, process.cwd());
  expect(short.output).toMatch(/more characters; call again with offset 1000/);
  expect((await executeBuiltinTool("web_fetch", { url: `${base}/data` }, process.cwd())).output).toContain('{"ok":true}');
  expect((await executeBuiltinTool("web_fetch", { url: `${base}/missing` }, process.cwd())).ok).toBe(false);
  expect((await executeBuiltinTool("web_fetch", { url: "file:///etc/passwd" }, process.cwd())).ok).toBe(false);
});

it("asks before fetching, also in plan mode, and offers a per-host rule", async () => {
  const backend = new MockQwenBackend([
    { answer: `<local_tool_call>${JSON.stringify({ name: "web_fetch", arguments: { url: `${base}/data` } })}</local_tool_call>` },
    { answer: "done" },
  ]);
  const asked: string[] = [];
  const session = new AgentSession({ cwd: process.cwd(), backend, model: "qwen3.7-plus", mode: "plan" });
  await session.runTurn("read it", { requestPermission: async (ev) => {
    asked.push(`${ev.kind}:${ev.title}`);
    return "reject_once";
  } });
  expect(asked).toEqual([`fetch:Fetch ${base}/data`]);
});
