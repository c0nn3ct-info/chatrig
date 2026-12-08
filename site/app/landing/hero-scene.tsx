import { useEffect, useRef } from "react";
import type { RefObject } from "react";
import type { HeroSceneHandle } from "./hero-scene-three.ts";
import "#app/styles/hero-scene.css";

/** The hero's backdrop. `stage` is the box under the copy that the figure fits into when the hero stacks. */
export function HeroScene({ stage }: { stage?: RefObject<HTMLElement | null> }) {
  const hostRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const host = hostRef.current;
    const canvas = canvasRef.current;
    if (!host || !canvas || typeof WebGL2RenderingContext === "undefined") return;

    const scheme = matchMedia("(prefers-color-scheme: dark)");
    const root = document.documentElement;
    let active = true;
    let themeObserver: MutationObserver | undefined;
    let onSchemeChange: (() => void) | undefined;
    let scene: HeroSceneHandle | undefined;

    // Defer the chunk until the backdrop has a size.
    const sizeObserver = new ResizeObserver(() => {
      if (!host.clientWidth) return;
      sizeObserver.disconnect();
      void import("./hero-scene-three.ts").then(({ bootHeroScene }) => {
        if (!active) return;
        let previousDark: boolean | undefined;
        const boot = () => {
          const colorScheme = getComputedStyle(host).colorScheme;
          const dark = colorScheme === "dark" || (colorScheme !== "light" && (
            root.classList.contains("dark") || (!root.classList.contains("light") && scheme.matches)
          ));
          if (dark === previousDark) return;
          previousDark = dark;
          scene?.dispose();
          scene = undefined;
          try {
            scene = bootHeroScene(host, canvas, dark, stage?.current);
          } catch {
            // A refused context leaves its canvas transparent.
          }
        };
        boot();
        onSchemeChange = boot;
        scheme.addEventListener("change", boot);
        themeObserver = new MutationObserver(boot);
        themeObserver.observe(root, { attributes: true, attributeFilter: ["class", "data-theme", "style"] });
      }).catch(() => undefined);
    });
    sizeObserver.observe(host);

    return () => {
      active = false;
      sizeObserver.disconnect();
      themeObserver?.disconnect();
      if (onSchemeChange) scheme.removeEventListener("change", onSchemeChange);
      scene?.dispose();
    };
  }, []);

  return (
    <div ref={hostRef} className="hero__backdrop" aria-hidden="true">
      <canvas ref={canvasRef} className="hero-scene" />
    </div>
  );
}
