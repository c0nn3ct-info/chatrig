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
  try {
    cancellationSignal.throwIfAborted();
    // `location` is where the command starts; the sandbox lets it write the session's directory only.
    const invocation = shellInvocation(command, cwd, sandbox);
    const terminal = await client.request(acp.methods.client.terminal.create, {
      sessionId,
      command: invocation.command,
      args: invocation.args,
      cwd: location,
      outputByteLimit: 40_000,
    }, requestOptions);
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
    return {
      ok: false,
      output: signal?.aborted ? "Command cancelled."
        : deadline.aborted ? `Command timed out after ${timeoutMs}ms.`
        : `Client terminal failed: ${(err as Error).message}`,
    };
  } finally {
    if (terminalId) {
      const handle = { sessionId, terminalId };
      const cleanup = () => ({ cancellationSignal: AbortSignal.timeout(3_000), stopWaitingOnCancel: true });
      if (!exited) await client.request(acp.methods.client.terminal.kill, handle, cleanup()).catch(() => {});
      await client.request(acp.methods.client.terminal.release, handle, cleanup()).catch(() => {});
    }
  }
}
