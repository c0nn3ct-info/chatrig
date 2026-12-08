import {
  Box3, DirectionalLight, Fog, HemisphereLight, InstancedMesh, LineSegments, Mesh, MeshBasicMaterial,
  PerspectiveCamera, Scene, Vector3, WebGLRenderer,
} from "three";
import type { BufferGeometry, Material, Object3D, Texture } from "three";
import { createAgent, createFloor, createPanes, scenePalette } from "./hero-scene-model.ts";
import { createTraffic, CYCLE_SECONDS, STILL_SECONDS } from "./hero-scene-traffic.ts";

export interface HeroSceneHandle {
  dispose(): void;
}

const STEP = 1000 / 60;
const CYCLE_STEPS = Math.round(CYCLE_SECONDS * 60);
const LENS = Math.tan(16 * Math.PI / 180);
const TAU = Math.PI * 2;
const EYE = new Vector3(2.65, 4.75, 12.8);
const AIM = new Vector3(0.36, 1.75, 0);

/**
 * Where the figure falls in the camera's view, as tangents of the angle off its axis (x right, y up). Perspective
 * makes these independent of the lens: a field of view scales them and a view offset moves them, so a framing can be
 * solved for any box on the canvas.
 */
function viewBounds(camera: PerspectiveCamera, objects: readonly Object3D[]) {
  camera.updateMatrixWorld();
  const box = new Box3();
  const corner = new Vector3();
  let left = Infinity;
  let right = -Infinity;
  let bottom = Infinity;
  let top = -Infinity;
  for (const object of objects) {
    box.setFromObject(object);
    for (let i = 0; i < 8; i++) {
      corner.set(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z);
      corner.applyMatrix4(camera.matrixWorldInverse);
      const u = corner.x / -corner.z;
      const v = corner.y / -corner.z;
      left = Math.min(left, u);
      right = Math.max(right, u);
      bottom = Math.min(bottom, v);
      top = Math.max(top, v);
    }
  }
  return { left, right, bottom, top };
}

/**
 * Boot the scene on its canvas. Beside the copy it frames itself to the right of it; when the page stacks and shows
 * `stage` (a box in the hero under the copy) it fits the whole figure into that box instead.
 */
export function bootHeroScene(
  host: HTMLDivElement, canvas: HTMLCanvasElement, dark: boolean, stage?: HTMLElement | null,
): HeroSceneHandle | undefined {
  const context = canvas.getContext("webgl2", { alpha: true, antialias: true });
  if (!context) return;

  const scene = new Scene();
  const renderer = new WebGLRenderer({ canvas, context, alpha: true });
  renderer.setClearColor(0, 0);
  const camera = new PerspectiveCamera(32, 1, 0.1, 66);
  camera.position.copy(EYE);
  camera.lookAt(AIM);

  const key = new DirectionalLight(0xffffff, dark ? 2.35 : 1.7);
  key.position.set(-4, 6, 3);
  const edge = new DirectionalLight(0xffffff, 1.05);
  edge.position.set(4, 2, -3);
  scene.add(key, edge, new HemisphereLight(0xffffff, 0x777777, dark ? 1.05 : 1));

  const palette = scenePalette(dark);
  scene.fog = new Fog(palette.ground, 13.2, 30);
  const agent = createAgent(palette);
  const panes = createPanes(palette);
  const traffic = createTraffic(agent.ports, panes, palette);
  scene.add(createFloor(palette), agent.root, traffic.root);
  for (const pane of panes) scene.add(pane.root);
  const figure = viewBounds(camera, [agent.root, traffic.root, ...panes.map((pane) => pane.root)]);

  const motion = matchMedia("(prefers-reduced-motion: reduce)");
  let width = 0;
  let height = 0;
  let dpr = 0;
  let placed = "";
  let onScreen = false;
  let lost = false;
  let dirty = true;
  let raf = 0;
  let lastTime = 0;
  let carry = 0;
  let tick = 55;

  function draw(seconds: number) {
    // A small, slow life: the windows float, the camera breathes, the prompt blinks. Every beat divides the cycle.
    const phase = seconds / CYCLE_SECONDS;
    for (const pane of panes) pane.drift(phase);
    camera.position.set(
      EYE.x + 0.2 * Math.sin(TAU * phase),
      EYE.y + 0.08 * Math.sin(TAU * 2 * phase + 0.6),
      EYE.z,
    );
    camera.lookAt(AIM);
    agent.blink(seconds % 1.2 < 0.6);
    traffic.paint(seconds);
    const turn = seconds / (CYCLE_SECONDS / 2);
    agent.activity(turn % 1);
    renderer.render(scene, camera);
    dirty = false;
  }

  function canDraw() {
    return width > 0 && height > 0 && onScreen && !document.hidden && !lost;
  }

  function frame(now: number) {
    raf = 0;
    if (!canDraw()) return;
    if (lastTime) carry += Math.min(now - lastTime, 100);
    lastTime = now;
    const steps = Math.floor((carry + 0.01) / STEP);
    if (steps) {
      tick = (tick + steps) % CYCLE_STEPS;
      carry = Math.max(0, carry - steps * STEP);
    }
    if (steps || dirty) draw(tick / 60);
    raf = requestAnimationFrame(frame);
  }

  function park() {
    cancelAnimationFrame(raf);
    raf = 0;
    lastTime = 0;
    carry = 0;
  }

  function sync() {
    if (!canDraw()) {
      park();
    } else if (motion.matches) {
      park();
      if (dirty) draw(STILL_SECONDS);
    } else if (!raf) {
      raf = requestAnimationFrame(frame);
    }
  }

  /** The stage box in canvas pixels, or nothing while the page lays the copy and the scene side by side. */
  function stageBox() {
    if (!stage || !stage.offsetHeight) return;
    const frame = canvas.getBoundingClientRect();
    const box = stage.getBoundingClientRect();
    return {
      left: box.left - frame.left, top: box.top - frame.top,
      right: box.right - frame.left, bottom: box.bottom - frame.top,
    };
  }

  function resize() {
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    const ratio = Math.min(devicePixelRatio || 1, 2);
    const box = stageBox();
    const key = [w, h, ratio, box ? Object.values(box).map(Math.round).join() : ""].join();
    if (key === placed) return;
    placed = key;
    width = w;
    height = h;
    dpr = ratio;
    if (w && h) {
      if (box && box.right > box.left && box.bottom > box.top) {
        // Stacked: the whole figure, as large as the stage's height and the screen's width hold it (the backdrop
        // bleeds to the screen's edges), centred on the stage. A little air on every side for the drift.
        const across = w * 0.94;
        const down = (box.bottom - box.top) * 0.88;
        const scale = Math.min(across / (figure.right - figure.left), down / (figure.top - figure.bottom));
        const x = (box.left + box.right) / 2 - (w / 2 + scale * (figure.left + figure.right) / 2);
        const y = (box.top + box.bottom) / 2 - (h / 2 - scale * (figure.bottom + figure.top) / 2);
        camera.fov = 2 * Math.atan(h / 2 / scale) * 180 / Math.PI;
        camera.setViewOffset(w, h, -x, -y, w, h);
      } else {
        // Keep the vantage point fixed. Shift the projection to put the laptop beside the copy.
        const compact = Math.min(1, Math.max(0, (1330 - w) / 306));
        const framingHeight = Math.min(h * 0.96, w * (0.425 - compact * 0.077), 650);
        const shift = 0.247 + compact * 0.039;
        camera.fov = 2 * Math.atan(LENS * h / framingHeight) * 180 / Math.PI;
        camera.setViewOffset(w, h, -w * shift, -h * (0.034 - compact * 0.023), w, h);
      }
      renderer.setPixelRatio(dpr);
      renderer.setSize(w, h, false);
      dirty = true;
    }
    sync();
  }

  function motionChanged() {
    dirty = true;
    sync();
  }

  function contextLost() {
    lost = true;
    park();
  }

  function contextRestored() {
    lost = false;
    dirty = true;
    sync();
  }

  const sizeObserver = new ResizeObserver(resize);
  const visibilityObserver = new IntersectionObserver(([entry]) => {
    onScreen = entry.isIntersecting;
    sync();
  });
  sizeObserver.observe(canvas);
  if (stage) sizeObserver.observe(stage);
  visibilityObserver.observe(host);
  window.addEventListener("resize", resize);
  document.addEventListener("visibilitychange", sync);
  motion.addEventListener("change", motionChanged);
  canvas.addEventListener("webglcontextlost", contextLost);
  canvas.addEventListener("webglcontextrestored", contextRestored);
  resize();

  return {
    dispose() {
      park();
      sizeObserver.disconnect();
      visibilityObserver.disconnect();
      window.removeEventListener("resize", resize);
      document.removeEventListener("visibilitychange", sync);
      motion.removeEventListener("change", motionChanged);
      canvas.removeEventListener("webglcontextlost", contextLost);
      canvas.removeEventListener("webglcontextrestored", contextRestored);

      const geometries = new Set<BufferGeometry>();
      const materials = new Set<Material>();
      const textures = new Set<Texture>();
      scene.traverse((object) => {
        if (!(object instanceof Mesh || object instanceof LineSegments)) return;
        if (object instanceof InstancedMesh) object.dispose();
        geometries.add(object.geometry);
        for (const material of Array.isArray(object.material) ? object.material : [object.material]) {
          materials.add(material);
          if (material instanceof MeshBasicMaterial && material.map) textures.add(material.map);
        }
      });
      for (const geometry of geometries) geometry.dispose();
      for (const material of materials) material.dispose();
      for (const texture of textures) texture.dispose();
      if (!lost) renderer.clear();
      renderer.dispose();
    },
  };
}
