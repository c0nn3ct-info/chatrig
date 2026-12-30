import { ENTER_KEY, textKeys } from "../browser/vnc-keys.js";

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

export interface PasteActions {
  text(value: string): void;
  enter(): void;
  cancel(): void;
}

/**
 * Raw terminal input as actions: a bracketed paste at once, typed text (or a paste from a
 * terminal without brackets) on Enter, and Enter alone. Escape sequences such as arrows are dropped.
 */
export function pasteReader(on: PasteActions): (chunk: string) => void {
  let rest = "";
  let typed = "";
  const send = (value: string) => {
    const text = value.replace(/[\r\n]+$/, "");
    if (text) on.text(text);
  };
  return (chunk) => {
    rest += chunk;
    while (rest) {
      if (rest.startsWith(PASTE_START)) {
        const end = rest.indexOf(PASTE_END);
        if (end < 0) {
          // Raw mode delivers Ctrl+C as a character: never let an unfinished paste swallow it.
          if (rest.includes("\x03")) {
            rest = "";
            on.cancel();
          }
          return;
        }
        const pasted = rest.slice(PASTE_START.length, end);
        rest = rest.slice(end + PASTE_END.length);
        send(pasted);
        continue;
      }
      if (rest[0] === "\x1b") {
        const sequence = /^\x1b(?:\[[0-?]*[ -/]*[@-~]|O[ -~]|[^[O\x03])/.exec(rest);
        if (sequence) {
          rest = rest.slice(sequence[0].length);
          continue;
        }
        if (!rest.includes("\x03")) return; // The rest of the sequence is still on its way.
        rest = rest.slice(rest.indexOf("\x03"));
      }
      const char = String.fromCodePoint(rest.codePointAt(0)!);
      rest = rest.slice(char.length);
      if (char === "\x03") {
        rest = typed = "";
        on.cancel();
        return;
      }
      if (char === "\r" || char === "\n") {
        const text = typed;
        typed = "";
        if (text) send(text);
        else on.enter();
      } else if (char === "\x7f" || char === "\b") typed = [...typed].slice(0, -1).join("");
      else if (char === "\x15") typed = "";
      else if (char >= " ") typed += char;
    }
  };
}

/**
 * macOS Screen Sharing shares its clipboard only with other Macs. So a paste into the terminal
 * of `chatrig login` is typed on the private screen, where the cursor is, and never shown or stored.
 * Returns a function that gives the terminal back.
 */
export function pasteFromTerminal(press: (keys: number[]) => Promise<void>): () => void {
  const input = process.stdin;
  if (!input.isTTY) return () => {};
  let queue = Promise.resolve();
  const send = (keys: number[], done: string) => {
    queue = queue.then(() => press(keys)).then(
      () => console.error(done),
      () => console.error("Chrome did not get the input. Try again."),
    );
  };
  const read = pasteReader({
    text: (value) => {
      // A line break would submit the form halfway through, a tab would leave the field.
      if (/[\x00-\x1f\x7f]/.test(value)) console.error("Not pasted: copy a single line without tabs.");
      else send(textKeys(value), "Pasted where the cursor is in Chrome.");
    },
    enter: () => send([ENTER_KEY], "Pressed Enter in Chrome."),
    cancel: () => process.kill(process.pid, "SIGINT"),
  });
  input.setEncoding("utf8");
  input.setRawMode(true);
  input.on("data", read);
  input.resume();
  process.stderr.write("\x1b[?2004h");
  console.error("Clipboard: click a field in Chrome, then paste into this terminal. The text is typed there and not shown here.");
  console.error("Enter in this terminal presses Enter in Chrome.");
  return () => {
    input.off("data", read);
    input.pause();
    input.setRawMode(false);
    process.stderr.write("\x1b[?2004l");
  };
}
