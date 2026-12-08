import {
  BoxGeometry, CanvasTexture, Color, ExtrudeGeometry, GridHelper, Group, InstancedMesh, Matrix4,
  Mesh, MeshBasicMaterial, MeshStandardMaterial, PlaneGeometry, Shape, SRGBColorSpace, Vector3,
} from "three";

// The frame and the screens use Alloy's neutral ramp. Amber is reserved for work in progress.
export function scenePalette(dark: boolean) {
  return dark
    ? {
      ground: 0x121110, grid: 0x34312e, shell: 0x4a4845, bezel: 0x242321, keys: 0x292826,
      face: 0x302e2b, quiet: 0x1c1b19, fill: 0x47443f, line: 0xc3c0b9, track: 0x6d6860,
      amber: 0xc6922a,
    }
    : {
      ground: 0xffffff, grid: 0xdbd8d4, shell: 0xbdb9b4, bezel: 0x948f88, keys: 0x746f68,
      face: 0xf9f8f6, quiet: 0xf0eeeb, fill: 0xe1ded9, line: 0x494640, track: 0xa39e96,
      amber: 0xc07c00,
    };
}

export type ScenePalette = ReturnType<typeof scenePalette>;
type Point = readonly [x: number, y: number, z: number];
export type Sockets = readonly [Vector3, Vector3];

export interface Pane {
  root: Group;
  sockets: Sockets;
  /** Float the window at this point of the cycle (0 to 1) and move its sockets with it. */
  drift(phase: number): void;
  activity(strength: number, quota: number): void;
}

const TAU = Math.PI * 2;

function roundedSlab(width: number, height: number, radius: number, depth: number, bevel: number) {
  const x = width / 2;
  const y = height / 2;
  const shape = new Shape();
  shape.moveTo(-x + radius, -y);
  shape.lineTo(x - radius, -y);
  shape.quadraticCurveTo(x, -y, x, -y + radius);
  shape.lineTo(x, y - radius);
  shape.quadraticCurveTo(x, y, x - radius, y);
  shape.lineTo(-x + radius, y);
  shape.quadraticCurveTo(-x, y, -x, y - radius);
  shape.lineTo(-x, -y + radius);
  shape.quadraticCurveTo(-x, -y, -x + radius, -y);
  return new ExtrudeGeometry(shape, {
    depth, bevelThickness: bevel, bevelSize: bevel, bevelSegments: 1, curveSegments: 4,
  }).translate(0, 0, -depth / 2);
}

function texture(width: number, height: number, paint: (ctx: CanvasRenderingContext2D) => void) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (ctx) paint(ctx);
  const map = new CanvasTexture(canvas);
  map.colorSpace = SRGBColorSpace;
  map.anisotropy = 4;
  return map;
}

function ink(color: number) {
  return `#${color.toString(16).padStart(6, "0")}`;
}

export function createFloor(palette: ScenePalette) {
  const root = new Group();
  const minorInk = new Color(palette.ground).lerp(new Color(palette.grid), 0.47);
  const minor = new GridHelper(48, 64, minorInk, minorInk);
  minor.position.set(0, -0.023, -12);
  const major = new GridHelper(48, 16, palette.grid, palette.grid);
  major.position.set(0, -0.019, -12);

  const shadow = new Mesh(new PlaneGeometry(6.8, 4.65), new MeshBasicMaterial({
    map: texture(64, 64, (ctx) => {
      const tone = ctx.createRadialGradient(32, 32, 6, 32, 32, 32);
      tone.addColorStop(0, "rgb(0 0 0 / 35%)");
      tone.addColorStop(0.6, "rgb(0 0 0 / 16%)");
      tone.addColorStop(1, "transparent");
      ctx.fillStyle = tone;
      ctx.fillRect(0, 0, 64, 64);
    }),
    transparent: true,
    depthWrite: false,
  }));
  shadow.rotation.x = -Math.PI / 2;
  shadow.position.set(-0.55, -0.009, 1.17);
  root.add(minor, major, shadow);
  return root;
}

function terminalTexture(palette: ScenePalette) {
  const mono = "ui-monospace, Menlo, monospace";
  return texture(1000, 600, (ctx) => {
    const fill = ink(palette.fill);
    const line = ink(palette.line);
    const amber = ink(palette.amber);
    ctx.fillStyle = ink(palette.quiet);
    ctx.fillRect(0, 0, 1000, 600);
    ctx.fillStyle = ink(palette.face);
    ctx.fillRect(0, 0, 1000, 102);
    ctx.fillRect(0, 500, 1000, 100);
    ctx.fillStyle = fill;
    ctx.fillRect(0, 100, 1000, 2);
    ctx.fillRect(0, 500, 1000, 2);

    ctx.fillStyle = ink(palette.track);
    for (const x of [42, 69, 96]) {
      ctx.beginPath();
      ctx.arc(x, 51, 6, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.fillStyle = line;
    ctx.font = "600 37px system-ui";
    ctx.fillText("Local terminal", 132, 62);
    ctx.font = `28px ${mono}`;
    ctx.textAlign = "right";
    ctx.fillText("~/repo", 957, 61);
    ctx.textAlign = "left";

    ctx.font = `37px ${mono}`;
    ctx.fillStyle = amber;
    ctx.fillText("$", 42, 181);
    ctx.fillStyle = line;
    ctx.fillText('chatrig -p "port this repo to Rust"', 88, 181);

    ctx.fillStyle = ink(palette.face);
    ctx.fillRect(29, 301, 942, 58);
    ctx.font = `32px ${mono}`;
    const commands = [
      ["Read", "src/tokenizer.ts"],
      ["Edit", "src/tokenizer.rs"],
      ["Run", "cargo test"],
    ];
    commands.forEach(([task, file], index) => {
      const y = 276 + index * 65;
      ctx.fillStyle = index === 1 ? amber : line;
      ctx.fillText(task, 44, y);
      ctx.fillStyle = line;
      ctx.fillText(file, 177, y);
    });
    ctx.fillText("Web chat", 43, 562);
    ctx.fillStyle = fill;
    ctx.fillRect(265, 544, 430, 6);
  });
}

export function createAgent(palette: ScenePalette) {
  const root = new Group();
  root.position.x = -0.55;
  const shell = new MeshStandardMaterial({ color: palette.shell, roughness: 0.55, metalness: 0.14 });
  const bezel = new MeshBasicMaterial({ color: palette.bezel });
  const keyInk = new MeshStandardMaterial({ color: palette.keys, roughness: 0.8 });
  const box = new BoxGeometry(1, 1, 1);

  const deck = new Mesh(roundedSlab(4.4, 2.68, 0.13, 0.115, 0.027), shell);
  deck.rotation.x = -Math.PI / 2;
  deck.position.set(0, 0.085, 1.2);
  root.add(deck);

  const keyboard = new Mesh(roundedSlab(3.92, 1.13, 0.085, 0.014, 0), bezel);
  keyboard.rotation.x = -Math.PI / 2;
  keyboard.position.set(0, 0.171, 0.64);
  root.add(keyboard);
  const keys = new InstancedMesh(box, keyInk, 45);
  const matrix = new Matrix4();
  let index = 0;
  for (let row = 0; row < 4; row++) {
    for (let column = 0; column < 12; column++) {
      if (row === 3 && column >= 4 && column <= 7) continue;
      matrix.makeScale(0.27, 0.051, 0.189).setPosition((column - 5.5) * 0.312, 0.195, 0.21 + row * 0.219);
      keys.setMatrixAt(index++, matrix);
    }
  }
  keys.setMatrixAt(index, matrix.makeScale(1.206, 0.051, 0.189).setPosition(0, 0.195, 0.867));
  root.add(keys);

  const pad = new Mesh(roundedSlab(1.55, 0.9, 0.065, 0.008, 0.006), bezel);
  pad.rotation.x = -Math.PI / 2;
  pad.position.set(0, 0.17, 1.83);
  const hinge = new Mesh(box, bezel);
  hinge.scale.set(3.88, 0.105, 0.15);
  hinge.position.set(0, 0.18, -0.035);
  root.add(pad, hinge);

  const lid = new Group();
  lid.position.set(0, 1.58, -0.24);
  lid.rotation.x = -0.16;
  const housing = new Mesh(roundedSlab(4.38, 2.78, 0.12, 0.095, 0.024), shell);
  const rim = new Mesh(roundedSlab(4.29, 2.7, 0.095, 0.026, 0.013), bezel);
  rim.position.z = 0.053;
  const display = new Mesh(
    new PlaneGeometry(4.13, 2.478),
    new MeshBasicMaterial({ map: terminalTexture(palette) }),
  );
  display.position.set(0, -0.019, 0.083);
  const webcam = new Mesh(box, keyInk);
  webcam.scale.set(0.048, 0.024, 0.008);
  webcam.position.set(0, 1.284, 0.083);
  const progress = new Mesh(box, new MeshBasicMaterial({ color: palette.amber }));
  progress.position.set(-0.97, -1.04, 0.09);
  // The prompt waiting on the row under the last command (texture x 44-62, y 447-477).
  const cursor = new Mesh(box, new MeshBasicMaterial({ color: palette.line }));
  cursor.scale.set(0.074, 0.124, 0.006);
  cursor.position.set(-1.846, -0.686, 0.086);
  lid.add(housing, rim, display, webcam, progress, cursor);
  root.add(lid);

  const portMaterial = new MeshBasicMaterial({ color: palette.track });
  const sockets = (x: number, z: number, side: boolean): Sockets => {
    const socket = (offset: number) => {
      const port = new Mesh(box, portMaterial);
      port.position.set(x + (side ? 0 : offset), 0.1, z + (side ? offset : 0));
      port.scale.set(side ? 0.125 : 0.08, 0.065, side ? 0.08 : 0.125);
      root.add(port);
      return root.localToWorld(port.position.clone());
    };
    return [socket(-0.058), socket(0.058)];
  };
  const ports = [
    sockets(-1.56, -0.16, false),
    sockets(2.21, 0.17, true),
    sockets(1.68, -0.16, false),
    sockets(2.21, 1.38, true),
  ];

  return {
    root, ports,
    blink(on: boolean) {
      cursor.visible = on;
    },
    activity(amount: number) {
      const width = 0.14 + 1.635 * amount;
      progress.scale.set(width, 0.031, 0.009);
      progress.position.x = -0.97 + width / 2;
    },
  };
}

const figures: readonly {
  position: Point; rotation: Point; scale: number; port: "bottom" | "left"; address: string; title: string;
}[] = [
  {
    position: [-3.18, 3.78, -3.7], rotation: [-0.05, 0.44, 0.09], scale: 1.19,
    port: "bottom", address: "chat.qwen.ai", title: "Qwen Web",
  },
  {
    position: [3.38, 3.28, -1.9], rotation: [-0.06, -0.24, -0.065], scale: 1.22,
    port: "bottom", address: "gemini.google.com", title: "Gemini Web",
  },
  {
    position: [0.55, 4.78, -4.0], rotation: [-0.13, 0.07, -0.065], scale: 0.88,
    port: "bottom", address: "chat.qwen.ai", title: "Review",
  },
  {
    position: [3.67, 1.32, 0.68], rotation: [-0.13, -0.27, -0.075], scale: 0.93,
    port: "left", address: "gemini.google.com", title: "Tests",
  },
];

// Each window floats on its own beat: `bob` and `roll` are whole turns per cycle, `lift` in scene units.
const drifts = [
  { bob: 3, roll: 2, lift: 0.075, phase: 0 },
  { bob: 3, roll: 2, lift: 0.07, phase: 0.37 },
  { bob: 4, roll: 3, lift: 0.06, phase: 0.61 },
  { bob: 4, roll: 3, lift: 0.055, phase: 0.18 },
] as const;

function paneTexture(palette: ScenePalette, address: string, title: string, reply: number, detail: number) {
  return texture(640, 400, (ctx) => {
    const fill = ink(palette.fill);
    ctx.fillStyle = fill;
    ctx.fillRect(0, 0, 640, 67);
    ctx.fillRect(280, 152, 326, 50);
    ctx.fillRect(34, 344, 572, 2);
    ctx.fillStyle = ink(palette.quiet);
    ctx.beginPath();
    ctx.roundRect(111, 15, 495, 37, 14);
    ctx.fill();
    ctx.fillStyle = ink(palette.track);
    for (const x of [31, 55, 79]) {
      ctx.beginPath();
      ctx.arc(x, 34, 5, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.fillStyle = ink(palette.line);
    ctx.font = "20px ui-monospace, Menlo, monospace";
    ctx.fillText(address, 128, 41);
    ctx.font = "600 35px system-ui";
    ctx.fillText(title, 34, 122);
    ctx.fillRect(316, 174, detail, 6);
    ctx.fillRect(64, 237, reply, 7);
    ctx.fillRect(64, 263, 0.73 * reply, 6);
    ctx.globalAlpha = 0.53;
    ctx.fillRect(64, 288, 0.49 * reply, 6);
    ctx.beginPath();
    ctx.arc(40, 240, 7, 0, Math.PI * 2);
    ctx.fill();
  });
}

export function createPanes(palette: ScenePalette): Pane[] {
  const frame = new MeshStandardMaterial({ color: palette.shell, metalness: 0.1, roughness: 0.55 });
  const slab = roundedSlab(2, 1.25, 0.095, 0.095, 0.025);
  const front = roundedSlab(1.95, 1.2, 0.082, 0.015, 0.007);
  const display = new PlaneGeometry(1.89, 1.18125);
  const box = new BoxGeometry(1, 1, 1);
  const quotaInk = new MeshBasicMaterial();
  const restingInk = new Color(palette.track);
  const brandInk = new Color(palette.amber);
  const quiet = new Color(palette.quiet);
  const face = new Color(palette.face);
  const meterColor = new Color();
  const matrix = new Matrix4();

  // The sample replies have the same line lengths on every boot.
  let seed = 0x63686174;
  const next = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 0x100000000;
  };

  return figures.map(({ position, rotation, scale, port, address, title }, index) => {
    const root = new Group();
    root.position.set(...position);
    root.rotation.set(...rotation);
    root.scale.setScalar(scale);
    const surface = new MeshBasicMaterial({ color: palette.face });
    const glass = new Mesh(front, surface);
    glass.position.z = 0.063;
    const ui = new MeshBasicMaterial({
      map: paneTexture(palette, address, title, 175 + next() * 160, 139 + next() * 113),
      transparent: true,
      depthWrite: false,
    });
    const labels = new Mesh(display, ui);
    labels.position.z = 0.082;
    root.add(new Mesh(slab, frame), glass, labels);

    const meter = new InstancedMesh(box, quotaInk, 4);
    for (let i = 0; i < 3; i++) {
      matrix.makeScale(0.136, 0.021, 0.009).setPosition(0.43 + i * 0.182, -0.482, 0.09);
      meter.setMatrixAt(i, matrix);
      meter.setColorAt(i, restingInk);
    }
    matrix.makeScale(0.031, 0.031, 0.009).setPosition(-0.819, -0.482, 0.09);
    meter.setMatrixAt(3, matrix);
    meter.setColorAt(3, restingInk);
    root.add(meter);

    const plugs: Mesh[] = [];
    const socket = (offset: number) => {
      const plug = new Mesh(box, frame);
      if (port === "left") {
        plug.position.set(-1.02, offset, 0);
        plug.scale.set(0.103, 0.088, 0.091);
      } else {
        plug.position.set(offset, -0.646, 0);
        plug.scale.set(0.088, 0.1, 0.091);
      }
      root.add(plug);
      plugs.push(plug);
      return root.localToWorld(plug.position.clone());
    };
    const sockets: Sockets = [socket(-0.066), socket(0.066)];
    const sway = drifts[index];

    let lastStrength = -1;
    let lastQuota = -1;
    return {
      root, sockets,
      drift(phase) {
        // Whole turns per cycle, so the loop closes on itself.
        const bob = TAU * (sway.bob * phase + sway.phase);
        const roll = TAU * (sway.roll * phase + sway.phase * 1.7);
        root.position.set(
          position[0] + 0.024 * Math.sin(roll),
          position[1] + sway.lift * Math.sin(bob),
          position[2],
        );
        root.rotation.set(
          rotation[0] + 0.012 * Math.sin(bob + 1.1),
          rotation[1] + 0.02 * Math.sin(roll),
          rotation[2] + 0.013 * Math.cos(roll),
        );
        // The cables hold on to the plugs, so they follow the window.
        for (let i = 0; i < plugs.length; i++) root.localToWorld(sockets[i].copy(plugs[i].position));
      },
      activity(strength, quota) {
        if (strength === lastStrength && quota === lastQuota) return;
        lastStrength = strength;
        lastQuota = quota;
        surface.color.lerpColors(quiet, face, 0.38 + strength * 0.62);
        ui.opacity = 0.64 + strength * 0.36;
        for (let i = 0; i < meter.count; i++) {
          const remaining = i === 3 ? 1 : Math.min(1, Math.max(0, quota * 3 - i));
          meter.setColorAt(i, meterColor.lerpColors(restingInk, brandInk, remaining * strength));
        }
        if (meter.instanceColor) meter.instanceColor.needsUpdate = true;
      },
    };
  });
}
