// What a turn's first message offers as the client's tools, and a reply that says it cannot use one of them.

/** The tool list of a first message. Its own lines: the instructions above it also name the tag inside sentences. */
const OFFER = /^<local_tools>\n([\s\S]*?)\n<\/local_tools>$/m;

/** Names of the client tools a message offers. */
export function offeredTools(content: string): string[] {
  const block = OFFER.exec(content)?.[1] ?? "";
  return [...new Set([...block.matchAll(/"name"\s*:\s*"([^"]+)"/g)].map((m) => m[1]))];
}

/** A refusal is short and says so at once; a longer reply that mentions one is an answer. */
const REFUSAL_LENGTH = 600;
const REFUSAL_START = 200;

/** The ways a reply says it cannot use the tool `name` (already escaped), and nothing looser. */
function refusals(name: string): RegExp[] {
  const quoted = `[\`'"«]?${name}[\`'"»]?(?![\\w.-])`;
  const cannot = "\\bI(?:\\s+(?:can(?:no|['’])t|cannot|can not|am (?:not able|unable) to|do(?:n['’]t| not) have(?: access to)?)|['’]m (?:not able|unable) to)" +
    "(?:\\s+(?:actually|directly))?(?:\\s+(?:access(?: to)?|use|call|invoke|run|execute))?\\s+(?:(?:the|a|an|any)\\s+)?";
  // What makes it about the tool itself and not about what it was asked to do with it.
  const itself = "(?:\\s+(?:tool|function)\\b|\\s+(?:here\\b|in this (?:environment|chat|conversation|session|context)\\b))";
  return [
    new RegExp(cannot + quoted + itself, "i"),
    new RegExp(`${quoted}\\s+(?:tool|function)\\s+(?:is\\s+not|isn['’]t|is\\s+unavailable)`, "i"),
    new RegExp(`(?:не могу|нет возможности)\\s+(?:получить доступ к|использовать|вызвать|запустить|выполнить)\\s+(?:инструмент[ау]?|функци[юи])\\s+${quoted}`, "i"),
    new RegExp(`(?:у меня нет|нет доступа к)\\s+(?:доступа к\\s+)?(?:инструмент[ау]?|функци[ий])\\s+${quoted}`, "i"),
    new RegExp(`инструмент\\s+${quoted}\\s+(?:мне\\s+)?(?:недоступен|не доступен)`, "i"),
  ];
}

/**
 * The offered tool a reply says it cannot use, with no call written: "I can't access the `read_file` tool in this
 * environment". Only for a message that offers the tools and does not itself ask about that one.
 */
export function refusedTool(content: string, reply: string): string | undefined {
  const offer = OFFER.exec(content);
  if (!offer || reply.length > REFUSAL_LENGTH || /<(?:local_)?tool_call>/.test(reply)) return undefined;
  const after = content.slice(offer.index + offer[0].length);
  const request = after.slice(Math.max(0, after.lastIndexOf("# Current Input")));
  return offeredTools(content).find((name) => {
    if (request.includes(name)) return false;
    return refusals(name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).some((form) => {
      const found = form.exec(reply);
      return found !== null && found.index < REFUSAL_START;
    });
  });
}

/** Asks again for the call a reply said it could not make. */
export function refusedToolNudge(name: string): string {
  return `\`${name}\` is one of the client's tools in <local_tools>: the client runs it, not you. ` +
    "Call it by writing a raw <local_tool_call> block in your reply, as the instructions above show, and stop to wait for its <local_tool_response>.";
}
