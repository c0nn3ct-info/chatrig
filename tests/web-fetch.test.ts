import fs from "node:fs";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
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

/** A project that denies web_fetch on localhost. */
function denying(): string {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "chatrig-fetch-"));
  fs.mkdirSync(path.join(cwd, ".chatrig"));
  fs.writeFileSync(path.join(cwd, ".chatrig", "permissions.json"), JSON.stringify({ deny: ["web_fetch(localhost)"] }));
  return cwd;
}

it("does not follow a redirect to a denied host", async () => {
  let reached = 0;
  const redirecting = http.createServer((req, res) => {
    if (req.url === "/secret") {
      reached++;
      return res.end("secret");
    }
    const to = req.url === "/away" ? `http://localhost:${port}/secret` : req.url === "/twice" ? "/away" : "/fine";
    if (req.url === "/fine") return res.setHeader("content-type", "text/plain").end("fine");
    res.writeHead(302, { location: to }).end();
  });
  await new Promise<void>((resolve) => redirecting.listen(0, "127.0.0.1", resolve));
  const port = (redirecting.address() as AddressInfo).port;
  const cwd = denying();
  const get = (where: string) => executeBuiltinTool("web_fetch", { url: `http://127.0.0.1:${port}${where}` }, cwd);
  try {
    for (const where of ["/away", "/twice"]) {
      const out = await get(where);
      expect(out.ok).toBe(false);
      expect(out.output).toContain("web_fetch(localhost)");
    }
    expect(reached).toBe(0);
    expect((await get("/here")).output).toContain("fine");
  } finally {
    redirecting.close();
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

it("does not return a rendered page that was redirected through a denied host", async () => {
  const cwd = denying();
  const backend = Object.assign(new MockQwenBackend(), {
    renderPage: async () => ({ title: "T", text: "secret", status: 200, urls: ["http://127.0.0.1/", "http://localhost/hop", "http://127.0.0.1/end"] }),
  });
  try {
    const out = await executeBuiltinTool("web_fetch", { url: "http://127.0.0.1/", render: "browser" }, cwd, undefined, { backend });
    expect(out.ok).toBe(false);
    expect(out.output).not.toContain("secret\n");
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

it.each([
  ["bare angle brackets", "<"], ["tags never closed", "<a "], ["script tags never closed", "<script>"], ["comments never closed", "<!--"],
  ["pre blocks never closed", "<pre>"], ["titles never closed", "<title>"], ["links never closed", '<a href="x">'], ["svg tags never closed", "<svg "],
  ["list items never closed", "<li "], ["headings never closed", "<h1 "], ["links in one tag", 'href="x" '], ["spaces inside pre", " "],
])("converts a page of %s at once", (name, unit) => {
  const body = unit.repeat(Math.ceil(400_000 / unit.length));
  const html = name === "spaces inside pre" ? `<pre>${body}x</pre>` : name === "links in one tag" ? `<a ${body}` : body;
  const started = performance.now();
  htmlToText(html, "https://e.x/");
  expect(performance.now() - started).toBeLessThan(2_000);
}, 120_000);

it("follows a redirect whose Location holds raw UTF-8", async () => {
  // Written by hand: Node's server only sends header characters up to 255.
  const asked: string[] = [];
  const server = net.createServer((socket) => socket.once("data", (data) => {
    const target = data.toString("latin1").split(" ")[1];
    asked.push(target);
    socket.end(target === "/"
      ? Buffer.from("HTTP/1.1 302 Found\r\nLocation: /статья\r\nContent-Length: 0\r\nConnection: close\r\n\r\n", "utf8")
      : "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 4\r\nConnection: close\r\n\r\nfine");
  }));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const out = await executeBuiltinTool("web_fetch", { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/` }, process.cwd());
    expect(asked).toEqual(["/", "/%D1%81%D1%82%D0%B0%D1%82%D1%8C%D1%8F"]);
    expect(out.output).toContain("fine");
  } finally {
    server.close();
  }
});

it("takes a '<' that opens no tag as text", () => {
  expect(htmlToText('x <= 5 <a href="/k">link</a> y <> <3 z', "https://e.x/").text).toBe("x <= 5 link (https://e.x/k) y <> <3 z");
  const started = Date.now();
  htmlToText(`${"< ".repeat(300_000)}>`);
  expect(Date.now() - started).toBeLessThan(2_000);
});
