import { once } from "node:events";
import type net from "node:net";
import { setTimeout as delay } from "node:timers/promises";

export const ENTER_KEY = 0xff0d;

/** X keysyms for text: Latin-1 as is, everything else as a Unicode keysym. */
export function textKeys(text: string): number[] {
  return [...text].map((char) => {
    const code = char.codePointAt(0)!;
    return code < 0x100 ? code : 0x1000000 + code;
  });
}

/**
 * Presses keys through a VNC server that needs no password, then closes the connection.
 * They reach whatever has the cursor on that screen, exactly like typing in a viewer.
 */
export async function pressKeys(socket: net.Socket, keys: number[], pauseMs = 8): Promise<void> {
  const signal = AbortSignal.timeout(15_000 + keys.length * pauseMs * 4);
  let received = Buffer.alloc(0);
  socket.on("error", () => {}); // A drop between reads shows up in the next read.
  const read = async (size: number) => {
    while (received.length < size) {
      const chunk = socket.read() as Buffer | null;
      if (chunk) received = Buffer.concat([received, chunk]);
      else if (socket.readableEnded || socket.destroyed) throw new Error("The private screen closed the connection.");
      else await once(socket, "readable", { signal });
    }
    const data = received.subarray(0, size);
    received = received.subarray(size);
    return data;
  };
  try {
    if (!/^RFB \d{3}\.\d{3}\n$/.test((await read(12)).toString("latin1"))) throw new Error("The private screen is not a VNC server.");
    socket.write("RFB 003.008\n");
    if (!(await read((await read(1))[0])).includes(1)) throw new Error("The private screen asks for a password.");
    socket.write(Buffer.from([1])); // No authentication.
    if ((await read(4)).readUInt32BE() !== 0) throw new Error("The private screen refused the connection.");
    socket.write(Buffer.from([1])); // Share the screen with the open viewer.
    await read((await read(24)).readUInt32BE(20)); // Its size, pixel format and name.
    for (const key of keys) {
      for (const down of [1, 0]) {
        const event = Buffer.alloc(8);
        event.writeUInt8(4, 0);
        event.writeUInt8(down, 1);
        event.writeUInt32BE(key, 4);
        socket.write(event);
        await delay(pauseMs, undefined, { signal });
      }
    }
    // The server answers in order, so one pixel back means every key was pressed.
    socket.write(Buffer.from([3, 0, 0, 0, 0, 0, 0, 1, 0, 1]));
    await read(1);
  } finally {
    socket.destroy();
  }
}
