import {
  BoxGeometry, CubicBezierCurve3, Group, Mesh, MeshBasicMaterial, TubeGeometry, Vector3,
} from "three";
import type { BufferAttribute } from "three";
import type { Pane, ScenePalette, Sockets } from "./hero-scene-model.ts";

const TURN = 9.6;
export const CYCLE_SECONDS = TURN * 2;
export const STILL_SECONDS = 5;

function ramp(time: number, from: number, to: number) {
  const x = Math.min(1, Math.max(0, (time - from) / (to - from)));
  return x * x * (3 - 2 * x);
}

// The cable pairs leave the laptop deck, bend out past the lid, and terminate at the browser ports.
const runs = [
  [[-4.43, 0.17, -0.54], [-3.52, 1.64, -3.1]],
  [[3.48, 0.15, -0.24], [3.34, 1.54, -1.63]],
  [[1.87, 0.62, -2.35], [0.62, 2.38, -4.78]],
  [[2.27, 0.1, 1.36], [1.92, 1.29, 1.13]],
] as const;

const SEGMENTS = 26;
const RADIAL = 5;
const TAU = Math.PI * 2;

const point = new Vector3();
const along = new Vector3();
const normal = new Vector3();
const binormal = new Vector3();
const scratch = new Vector3();

/** The curve's direction at t, from the Bezier derivative: no allocation per call. */
function tangentAt(path: CubicBezierCurve3, t: number, target: Vector3) {
  const u = 1 - t;
  target.subVectors(path.v1, path.v0).multiplyScalar(3 * u * u);
  target.addScaledVector(scratch.subVectors(path.v2, path.v1), 6 * u * t);
  target.addScaledVector(scratch.subVectors(path.v3, path.v2), 3 * t * t);
  return target.normalize();
}

/**
 * Rewrite a cable's tube in place along its (moved) curve, in TubeGeometry's vertex order. The frames are carried
 * along the curve from a fixed start, so the tube never twists; the start sits at the laptop and does not move.
 */
function retube(path: CubicBezierCurve3, length: number, radius: number, positions: BufferAttribute) {
  const array = positions.array as Float32Array;
  let k = 0;
  for (let i = 0; i <= SEGMENTS; i++) {
    const t = path.getUtoTmapping(i / SEGMENTS, (i / SEGMENTS) * length);
    path.getPoint(t, point);
    tangentAt(path, t, along);
    if (i === 0) {
      const x = Math.abs(along.x);
      const y = Math.abs(along.y);
      const z = Math.abs(along.z);
      scratch.set(x <= y && x <= z ? 1 : 0, y < x && y <= z ? 1 : 0, z < x && z < y ? 1 : 0);
      normal.crossVectors(along, scratch).normalize();
    } else {
      normal.addScaledVector(along, -normal.dot(along)).normalize();
    }
    binormal.crossVectors(along, normal);
    for (let j = 0; j <= RADIAL; j++) {
      const v = (j / RADIAL) * TAU;
      const sin = Math.sin(v);
      const cos = -Math.cos(v);
      array[k++] = point.x + radius * (cos * normal.x + sin * binormal.x);
      array[k++] = point.y + radius * (cos * normal.y + sin * binormal.y);
      array[k++] = point.z + radius * (cos * normal.z + sin * binormal.z);
    }
  }
  positions.needsUpdate = true;
}

const outbound = [0.1, 2.88, 6.14];
const inbound = [1.82, 4.47, 7.82];

function progress(time: number, departures: readonly number[], duration: number) {
  for (let i = 0; i < departures.length; i++) {
    const t = (time - departures[i]) / duration;
    if (t > 0 && t < 1) return t;
  }
  return -1;
}

export function createTraffic(ports: readonly Sockets[], panes: readonly Pane[], palette: ScenePalette) {
  const root = new Group();
  const wire = new MeshBasicMaterial({ color: palette.track });
  const signal = new MeshBasicMaterial({ color: palette.amber });
  const capsule = new BoxGeometry(0.21, 0.048, 0.052);
  const axis = new Vector3(1, 0, 0);
  const tangent = new Vector3();
  const ahead = new Vector3();
  const lanes = panes.map((pane, i) => {
    const [bend, approach] = runs[i];
    return pane.sockets.map((socket, lane) => {
      const offset = lane === 0 ? -0.061 : 0.061;
      const side = i === 3;
      const guide = ([x, y, z]: readonly [number, number, number]) => (
        new Vector3(x + (side ? 0 : offset), y + (side ? offset : 0), z)
      );
      // The curve ends on the pane's own socket vector, which the pane moves as it floats.
      const reach = guide(approach);
      const path = new CubicBezierCurve3(ports[i][lane], guide(bend), reach.clone(), socket);
      const radius = i < 2 ? 0.014 : 0.011;
      const trace = new Mesh(new TubeGeometry(path, SEGMENTS, radius, RADIAL, false), wire);
      // The bounds are from the resting pose; a floating cable must not be culled on them.
      trace.frustumCulled = false;
      const packet = new Mesh(capsule, signal);
      root.add(trace, packet);
      return {
        path, packet, length: path.getLength(), reach, rest: socket.clone(), radius,
        positions: trace.geometry.getAttribute("position") as BufferAttribute,
      };
    });
  });

  function move(pane: number, lane: number, travel: number) {
    const { path, packet, length } = lanes[pane][lane];
    packet.visible = travel > 0 && travel < 1;
    if (!packet.visible) return;
    const u = lane === 0 ? travel : 1 - travel;
    path.getPointAt(u, packet.position);
    if (u < 0.99) {
      tangent.subVectors(path.getPointAt(u + 0.01, ahead), packet.position);
    } else {
      tangent.subVectors(packet.position, path.getPointAt(u - 0.01, ahead));
    }
    packet.quaternion.setFromUnitVectors(axis, tangent.normalize());
    const size = Math.min(1, length / 1.05) * (pane < 2 ? 1 : 0.75);
    packet.scale.setScalar(size * (0.55 + 0.45 * ramp(travel, 0, 0.15) * (1 - ramp(travel, 0.85, 1))));
  }

  // Bend each cable after its pane: the end follows the socket, the approach follows most of the way, the laptop end
  // stays put. The arc-length table is kept from the resting pose; the drift is too small to skew it.
  function flex() {
    for (const pane of lanes) {
      for (const { path, length, reach, rest, radius, positions } of pane) {
        path.v2.copy(reach).addScaledVector(scratch.subVectors(path.v3, rest), 0.75);
        retube(path, length, radius, positions);
      }
    }
  }

  function paint(time: number) {
    flex();
    const turn = time % TURN;
    for (let i = 0; i < 2; i++) {
      const age = (time + CYCLE_SECONDS - i * TURN) % CYCLE_SECONDS;
      const live = 1 - ramp(age, 8.7, TURN) + ramp(age, CYCLE_SECONDS - 0.85, CYCLE_SECONDS);
      // Refill while parked, then spend one segment at each response.
      const quota = 1 - (
        ramp(age, 2.25, 2.85) + ramp(age, 5.0, 5.65) + ramp(age, 7.85, 8.7)
      ) / 3 + ramp(age, TURN + 1, CYCLE_SECONDS - 1);
      panes[i].activity(live, quota);
      move(i, 0, progress(age, outbound, 1.47));
      move(i, 1, progress(age, inbound, 1.38));
    }

    // Two smaller chats handle separate subagent runs while the main reply returns.
    for (let i = 2; i < panes.length; i++) {
      const age = turn - (i - 2) * 0.58;
      const busy = ramp(age, 3.4, 4.6) * (1 - ramp(age, 6.55, 7.95));
      panes[i].activity(busy * 0.7, 0);
      move(i, 0, (age - 3.62) / 1.62);
      move(i, 1, (age - 5.78) / 1.2);
    }
  }

  return { root, paint };
}
