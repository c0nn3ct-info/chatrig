import * as acp from "@agentclientprotocol/sdk";
import { resolvePathInCwd, type ToolExecutionResult } from "../agent/tools.js";
import { shellInvocation, type SandboxMode } from "../agent/sandbox.js";

export async function executeClientTerminal(
  client: acp.AgentContext,
  sessionId: string,
  cwd: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
  sandbox: SandboxMode = "off",
): Promise<ToolExecutionResult> {
  const command = typeof args.command === "string" ? args.command : "";
  if (!command.trim()) return { ok: false, output: "Error: 'command' is required." };
  const location = resolvePathInCwd(cwd, typeof args.cwd === "string" ? args.cwd : undefined);
  const timeoutMs = typeof args.timeout_ms === "number" && Number.isFinite(args.timeout_ms)
    ? Math.min(300_000, Math.max(1_000, Math.trunc(args.timeout_ms)))
    : 60_000;
  const deadline = AbortSignal.timeout(timeoutMs);
  const cancellationSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const requestOptions = { cancellationSignal, stopWaitingOnCancel: true };
  let terminalId: string | undefined;
  let exited = false;
  const cleanup = () => ({ cancellationSignal: AbortSignal.timeout(3_000), stopWaitingOnCancel: true });
  const end = async (id: string) => {
    const handle = { sessionId, terminalId: id };
    if (!exited) await client.request(acp.methods.client.terminal.kill, handle, cleanup()).catch(() => {});
    await client.request(acp.methods.client.terminal.release, handle, cleanup()).catch(() => {});
  };
  try {
    cancellationSignal.throwIfAborted();
    // `location` is where the command starts; the sandbox lets it write the session's directory only.
    const invocation = shellInvocation(command, cwd, sandbox);
    const creating = client.request<acp.CreateTerminalResponse, acp.CreateTerminalRequest>(acp.methods.client.terminal.create, {
      sessionId,
      command: invocation.command,
      args: invocation.args,
      cwd: location,
      outputByteLimit: 40_000,
    });
    // A client may still start the command after we stop waiting for it: end that terminal when it reports it.
    const terminal = await unlessAborted(creating, cancellationSignal).catch((err) => {
      void creating.then((late) => end(late.terminalId), () => {});
      throw err;
    });
    terminalId = terminal.terminalId;
    const handle = { sessionId, terminalId };
    const { exitCode, signal: exitSignal } = await client.request<acp.WaitForTerminalExitResponse, acp.WaitForTerminalExitRequest>(
      acp.methods.client.terminal.waitForExit, handle,
      requestOptions,
    );
    exited = true;
    const result = await client.request<acp.TerminalOutputResponse, acp.TerminalOutputRequest>(
      acp.methods.client.terminal.output, handle, requestOptions,
    );
    return {
      ok: exitCode === 0,
      output: [
        `Exit code: ${exitCode ?? exitSignal ?? "unknown"}`,
        result.truncated ? "[Earlier terminal output truncated]" : "",
        result.output,
      ].filter(Boolean).join("\n\n"),
    };
  } catch (err) {
    const reason = signal?.aborted ? "Command cancelled."
      : deadline.aborted ? `Command timed out after ${timeoutMs}ms.`
      : `Client terminal failed: ${(err as Error).message}`;
    let partial = "";
    if (terminalId && !exited) {
      // What the command printed before it was stopped says why it was still running.
      const handle = { sessionId, terminalId };
      await client.request(acp.methods.client.terminal.kill, handle, cleanup()).catch(() => {});
      exited = true;
      partial = await client.request<acp.TerminalOutputResponse, acp.TerminalOutputRequest>(acp.methods.client.terminal.output, handle, cleanup())
        .then((result) => result.output, () => "");
    }
    return { ok: false, output: [reason, partial].filter(Boolean).join("\n\n") };
  } finally {
    if (terminalId) await end(terminalId);
  }
}

/** The promise, or a rejection as soon as the signal aborts; the promise itself is left to settle. */
function unlessAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}
