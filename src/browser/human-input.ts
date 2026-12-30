import type { CDPSession, Page } from "playwright-core";

// Pointer input the way a hand on a mouse gives it, over CDP: the pointer moves
// along a curve with uneven steps, rests, then presses and releases. Pages that
// score their visitors (anti-bot scripts) see ordinary trusted input events.
//
// Elements are named by "finders": JavaScript expressions evaluated in the page
// that return the element (or null), e.g.
//   `[...document.querySelectorAll('button')].find(b => b.getAttribute('aria-label') === 'Send')`

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** The viewport rectangle of the element a finder returns, or null. */
export async function rectOf(page: Page, finder: string): Promise<Rect | null> {
  return page.evaluate(`(() => { const el = ${finder}; if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; })()`) as Promise<Rect | null>;
}

/**
 * The element's rectangle once it holds still: a page that is still loading shifts its composer, and a menu
 * grows into place, so a single reading may name where the element no longer is.
 */
export async function stillRect(read: () => Promise<Rect | null>, timeoutMs = 2_000, everyMs = 120): Promise<Rect | null> {
  const deadline = Date.now() + timeoutMs;
  let last = await read();
  while (last && Date.now() < deadline) {
    await sleep(everyMs);
    const next = await read();
    if (next && next.x === last.x && next.y === last.y && next.w === last.w && next.h === last.h) return next;
    last = next;
  }
  return last;
}

/** Whether a point is on a rectangle. */
export function onRect(r: Rect | null, p: { x: number; y: number }): boolean {
  return Boolean(r) && p.x >= r!.x && p.x <= r!.x + r!.w && p.y >= r!.y && p.y <= r!.y + r!.h;
}

/** Polls until the finder's expression is truthy in the page; false on timeout. */
export async function waitForFinder(page: Page, finder: string, timeoutMs: number, everyMs = 150): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await page.evaluate(`!!(${finder})`).catch(() => false)) return true;
    if (Date.now() >= deadline) return false;
    await sleep(everyMs);
  }
}

/** One tab's pointer, kept between actions so each move starts where the last one ended. */
export class HumanPointer {
  private position: { x: number; y: number };

  constructor(private readonly cdp: CDPSession, private readonly page: Page) {
    this.position = { x: 380 + Math.random() * 240, y: 300 + Math.random() * 140 };
  }

  /**
   * Moves onto the element along a curve and returns where the pointer rests.
   * `sideways` first moves straight across, then along: the pointer stays on an
   * open submenu's trigger row until it is over the submenu.
   */
  async moveTo(finder: string, what: string, opts?: { sideways?: boolean; scroll?: boolean }): Promise<{ x: number; y: number }> {
    if (opts?.scroll !== false) {
      await this.page.evaluate(`(() => { const el = ${finder}; if (el && el.scrollIntoView) { const r = el.getBoundingClientRect(); if (r.top < 0 || r.bottom > innerHeight) el.scrollIntoView({ block: 'center' }); } })()`).catch(() => {});
    }
    const r = await stillRect(() => rectOf(this.page, finder).catch(() => null));
    if (!r || r.w === 0 || r.h === 0) throw new Error(`${what} is not on the page.`);
    const tx = r.x + r.w * (0.3 + Math.random() * 0.4);
    const ty = r.y + r.h * (0.3 + Math.random() * 0.4);
    const from = this.position;
    if (opts?.sideways) {
      for (const [x0, y0, x1, y1] of [[from.x, from.y, tx, from.y], [tx, from.y, tx, ty]] as const) {
        const steps = 8 + Math.floor(Math.random() * 5);
        for (let k = 1; k <= steps; k++) {
          await this.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: x0 + ((x1 - x0) * k) / steps, y: y0 + ((y1 - y0) * k) / steps });
          await sleep(10 + Math.random() * 12);
        }
      }
    } else {
      const cx = (from.x + tx) / 2 + (Math.random() - 0.5) * 120;
      const cy = (from.y + ty) / 2 + (Math.random() - 0.5) * 120;
      const steps = 16 + Math.floor(Math.random() * 12);
      for (let k = 1; k <= steps; k++) {
        const t = k / steps;
        const e = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;
        const x = (1 - e) ** 2 * from.x + 2 * (1 - e) * e * cx + e * e * tx;
        const y = (1 - e) ** 2 * from.y + 2 * (1 - e) * e * cy + e * e * ty;
        await this.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
        await sleep(8 + Math.random() * 14);
      }
    }
    this.position = { x: tx, y: ty };
    return this.position;
  }

  /** Moves onto the element and clicks it. */
  async click(finder: string, what: string, opts?: { sideways?: boolean }): Promise<void> {
    let at = await this.moveTo(finder, what, opts);
    await sleep(60 + Math.random() * 110);
    // The element may have moved while the pointer was on its way: follow it.
    for (let i = 0; i < 3 && !onRect(await rectOf(this.page, finder).catch(() => null), at); i++) {
      at = await this.moveTo(finder, what, opts);
      await sleep(60 + Math.random() * 110);
    }
    const { x, y } = at;
    await this.cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
    await sleep(45 + Math.random() * 70);
    await this.cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
  }
}
