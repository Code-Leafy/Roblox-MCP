// Copyright (c) 2026 Code-Leafy. MIT License - see LICENSE.
/**
 * Pure camera projection math: world point -> screen pixel, and the inverse
 * screen pixel -> world ray. No host/game access, no mutation of inputs.
 *
 * Camera model (Roblox CFrame convention):
 *  - position: camera world position (Vector3-like {x,y,z})
 *  - rightVector / upVector / lookVector: orthonormal camera axes; look is
 *    the FORWARD direction (toward what the camera sees), i.e. -Z in Roblox
 *    CFrame terms.
 *  - matrixRows alternative: [right, up, back] rows, where back = -look
 *    (Roblox CFrame matrix rows are the X/right, Y/up, Z/back axes).
 *    lookVector is derived as -row[2] when no explicit lookVector is given.
 *  - If only lookVector is given, right/up are derived with world-up
 *    (0,1,0) (falling back to (1,0,0) when look is parallel to world-up):
 *    back = -look; right = normalize(cross(up0, back)); up = cross(back, right).
 *    For look=(0,0,-1) this yields right=(1,0,0), up=(0,1,0).
 *
 * Perspective formula (fovYDegrees = VERTICAL field of view, degrees):
 *   rel        = world - position
 *   camX       = dot(rel, right)      // camera-space right
 *   camY       = dot(rel, up)         // camera-space up
 *   depth      = dot(rel, look)       // forward depth along view axis
 *   tanHalf    = tan(fovY / 2)
 *   aspect     = viewport.width / viewport.height
 *   ndcX       = (camX / depth) / (tanHalf * aspect)
 *   ndcY       = (camY / depth) / tanHalf
 *   screenX    = (ndcX + 1) / 2 * viewport.width
 *   screenY    = (1 - ndcY) / 2 * viewport.height   // pixel Y grows downward
 * Points with depth <= 1e-9 are behind (or on) the camera plane:
 * { behind: true, x: null, y: null, ndc: null } — never a division artifact.
 *
 * screenToWorldRay is the exact inverse direction construction:
 *   ndcX = 2*screenX/width - 1;  ndcY = 1 - 2*screenY/height
 *   dir  = normalize(look + right*(ndcX*tanHalf*aspect) + up*(ndcY*tanHalf))
 *   origin = camera position (a point at distance d along the ray is
 *   origin + dir*d, optionally returned via opts.distance).
 */

export interface Vec3Like {
  x: number;
  y: number;
  z: number;
}

export interface CameraCFrameLike {
  position: Vec3Like;
  lookVector?: Vec3Like;
  rightVector?: Vec3Like;
  upVector?: Vec3Like;
  /** [right, up, back] rows (back = -look), Roblox CFrame matrix order. */
  matrixRows?: Vec3Like[] | [Vec3Like, Vec3Like, Vec3Like];
}

export interface ViewportLike {
  width: number;
  height: number;
}

export interface WorldToScreenArgs {
  cameraCFrame: CameraCFrameLike;
  fovYDegrees: number;
  viewport: ViewportLike;
  world: Vec3Like;
}

export interface WorldToScreenResult {
  x: number | null;
  y: number | null;
  behind: boolean;
  ndc: { x: number; y: number } | null;
  /** Forward depth along the view axis (<= 0 when behind). */
  depth: number;
}

export interface ScreenToWorldRayArgs {
  screenX: number;
  screenY: number;
  cameraCFrame: CameraCFrameLike;
  fovYDegrees: number;
  viewport: ViewportLike;
  /** Optional distance along the ray for a returned `point`. */
  distance?: number;
}

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export interface ScreenToWorldRayResult {
  origin: Vec3;
  direction: Vec3;
  /** origin + direction*distance, present only when distance was given. */
  point?: Vec3;
}

const EPS = 1e-9;

function vec(v: Vec3Like, name: string): Vec3 {
  if (!v || typeof v !== "object") throw new RangeError(`${name} must be a {x,y,z} vector`);
  const { x, y, z } = v;
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
    throw new RangeError(`${name} components must be finite numbers`);
  }
  return { x, y, z };
}

function dot(a: Vec3, b: Vec3): number {
  return a.x * b.x + a.y * b.y + a.z * b.z;
}

function cross(a: Vec3, b: Vec3): Vec3 {
  return {
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x,
  };
}

function length(v: Vec3): number {
  return Math.sqrt(dot(v, v));
}

function normalize(v: Vec3, name: string): Vec3 {
  const len = length(v);
  if (!(len > EPS)) throw new RangeError(`${name} must be a non-zero vector`);
  return { x: v.x / len, y: v.y / len, z: v.z / len };
}

function scaled(v: Vec3, s: number): Vec3 {
  return { x: v.x * s, y: v.y * s, z: v.z * s };
}

function add(a: Vec3, b: Vec3): Vec3 {
  return { x: a.x + b.x, y: a.y + b.y, z: a.z + b.z };
}

/** Resolve a camera spec into normalized orthonormal {right, up, look}. */
export function resolveCameraAxes(camera: CameraCFrameLike): { right: Vec3; up: Vec3; look: Vec3 } {
  if (!camera || typeof camera !== "object") throw new RangeError("cameraCFrame is required");
  let right = camera.rightVector ? normalize(vec(camera.rightVector, "rightVector"), "rightVector") : undefined;
  let up = camera.upVector ? normalize(vec(camera.upVector, "upVector"), "upVector") : undefined;
  let look = camera.lookVector ? normalize(vec(camera.lookVector, "lookVector"), "lookVector") : undefined;

  if (camera.matrixRows !== undefined) {
    const rows = camera.matrixRows;
    if (!Array.isArray(rows) || rows.length !== 3) {
      throw new RangeError("matrixRows must be [right, up, back] (3 rows)");
    }
    right = normalize(vec(rows[0], "matrixRows[0] (right)"), "matrixRows[0]");
    up = normalize(vec(rows[1], "matrixRows[1] (up)"), "matrixRows[1]");
    const back = normalize(vec(rows[2], "matrixRows[2] (back)"), "matrixRows[2]");
    if (!look) look = scaled(back, -1);
  }

  if (!look && right && up) {
    look = normalize(cross(right, up), "lookVector derived from right x up");
  }
  if (!look) {
    throw new RangeError("cameraCFrame needs lookVector, matrixRows [right, up, back], or both rightVector and upVector");
  }
  if (!right || !up) {
    const back = scaled(look, -1);
    let up0: Vec3 = { x: 0, y: 1, z: 0 };
    if (Math.abs(dot(up0, back)) > 1 - EPS) up0 = { x: 1, y: 0, z: 0 };
    right = normalize(cross(up0, back), "derived rightVector");
    up = cross(back, right);
  }
  return { right, up, look };
}

function validateViewport(viewport: ViewportLike): { width: number; height: number; aspect: number; tanHalf: number } {
  if (!viewport || !(viewport.width > 0) || !(viewport.height > 0) ||
      !Number.isFinite(viewport.width) || !Number.isFinite(viewport.height)) {
    throw new RangeError("viewport width/height must be positive finite numbers");
  }
  return { width: viewport.width, height: viewport.height, aspect: viewport.width / viewport.height, tanHalf: 0 };
}

function tanHalfFov(fovYDegrees: number): number {
  if (!Number.isFinite(fovYDegrees) || fovYDegrees <= 0 || fovYDegrees >= 180) {
    throw new RangeError("fovYDegrees must be in (0, 180)");
  }
  return Math.tan((fovYDegrees * Math.PI) / 360);
}

/**
 * Project a world point to screen pixels. Behind-camera points return
 * { behind: true, x: null, y: null, ndc: null, depth }.
 */
export function worldToScreen(args: WorldToScreenArgs): WorldToScreenResult {
  if (!args || typeof args !== "object") throw new RangeError("worldToScreen requires an args object");
  const position = vec(args.cameraCFrame?.position, "cameraCFrame.position");
  const { right, up, look } = resolveCameraAxes(args.cameraCFrame);
  const { width, height, aspect } = validateViewport(args.viewport);
  const tanHalf = tanHalfFov(args.fovYDegrees);
  const world = vec(args.world, "world");
  const rel: Vec3 = { x: world.x - position.x, y: world.y - position.y, z: world.z - position.z };
  const depth = dot(rel, look);
  if (!(depth > EPS)) {
    return { x: null, y: null, behind: true, ndc: null, depth };
  }
  const ndcX = dot(rel, right) / depth / (tanHalf * aspect);
  const ndcY = dot(rel, up) / depth / tanHalf;
  return {
    x: ((ndcX + 1) / 2) * width,
    y: ((1 - ndcY) / 2) * height,
    behind: false,
    ndc: { x: ndcX, y: ndcY },
    depth,
  };
}

/** Inverse of worldToScreen: screen pixel -> world ray {origin, direction}. */
export function screenToWorldRay(args: ScreenToWorldRayArgs): ScreenToWorldRayResult {
  if (!args || typeof args !== "object") throw new RangeError("screenToWorldRay requires an args object");
  if (!Number.isFinite(args.screenX) || !Number.isFinite(args.screenY)) {
    throw new RangeError("screenX/screenY must be finite numbers");
  }
  const position = vec(args.cameraCFrame?.position, "cameraCFrame.position");
  const { right, up, look } = resolveCameraAxes(args.cameraCFrame);
  const { width, height, aspect } = validateViewport(args.viewport);
  const tanHalf = tanHalfFov(args.fovYDegrees);
  const ndcX = (2 * args.screenX) / width - 1;
  const ndcY = 1 - (2 * args.screenY) / height;
  const dir = add(
    add(look, scaled(right, ndcX * tanHalf * aspect)),
    scaled(up, ndcY * tanHalf),
  );
  const direction = normalize(dir, "ray direction");
  const result: ScreenToWorldRayResult = {
    origin: { ...position },
    direction,
  };
  if (args.distance !== undefined) {
    if (!Number.isFinite(args.distance) || args.distance < 0) {
      throw new RangeError("distance must be a non-negative finite number");
    }
    result.point = add(position, scaled(direction, args.distance));
  }
  return result;
}

/** Alias: projection naming used by some callers. */
export const projectWorldToScreen = worldToScreen;
