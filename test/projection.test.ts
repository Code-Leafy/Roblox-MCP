// Pure-math tests for src/analyze/projection.ts (worldToScreen / screenToWorldRay).
// Run: npm run build && node --experimental-strip-types --test test/projection.test.ts
// Erasable TS only (type annotations / interfaces / `as`) for strip-types.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as proj from "../dist/analyze/projection.js";

const IDENTITY: proj.CameraCFrameLike = {
  position: { x: 0, y: 0, z: 0 },
  rightVector: { x: 1, y: 0, z: 0 },
  upVector: { x: 0, y: 1, z: 0 },
  lookVector: { x: 0, y: 0, z: -1 },
};
const VP: proj.ViewportLike = { width: 1920, height: 1080 };

function closeTo(actual: number | null, expected: number, eps: number, label: string): void {
  assert.ok(actual !== null && Math.abs(actual - expected) <= eps,
    `${label}: expected ~${expected}, got ${actual}`);
}

test("worldToScreen identity camera looking -Z: ahead-center -> viewport center", () => {
  const r: proj.WorldToScreenResult = proj.worldToScreen({
    cameraCFrame: IDENTITY, fovYDegrees: 90, viewport: VP, world: { x: 0, y: 0, z: -10 },
  });
  assert.equal(r.behind, false);
  closeTo(r.x, 960, 1e-9, "center x");
  closeTo(r.y, 540, 1e-9, "center y");
  assert.ok(r.ndc !== null);
  closeTo(r.ndc.x, 0, 1e-12, "ndcX center");
  closeTo(r.ndc.y, 0, 1e-12, "ndcY center");
  assert.equal(r.depth, 10);
});

test("worldToScreen: right offset -> x > center, up offset -> y < center (pixel Y down)", () => {
  const right: proj.WorldToScreenResult = proj.worldToScreen({
    cameraCFrame: IDENTITY, fovYDegrees: 90, viewport: VP, world: { x: 10, y: 0, z: -10 },
  });
  assert.ok(right.x !== null && right.x > 960, `right point should be right of center, got ${right.x}`);
  // fovY 90 -> tanHalf 1; aspect 16/9; camX/depth = 1 -> ndcX = 1/aspect = 0.5625
  closeTo(right.x, ((0.5625 + 1) / 2) * 1920, 1e-6, "right x exact");
  closeTo(right.y, 540, 1e-9, "right y stays center");

  const up: proj.WorldToScreenResult = proj.worldToScreen({
    cameraCFrame: IDENTITY, fovYDegrees: 90, viewport: VP, world: { x: 0, y: 10, z: -10 },
  });
  assert.ok(up.y !== null && up.y < 540, `up point should be above center (smaller pixel y), got ${up.y}`);
  closeTo(up.y, 0, 1e-6, "up point at top edge for fovY=90 (camY/depth=1=tanHalf)");
});

test("worldToScreen: behind camera -> behind:true with nulls (no division artifact)", () => {
  const r: proj.WorldToScreenResult = proj.worldToScreen({
    cameraCFrame: IDENTITY, fovYDegrees: 90, viewport: VP, world: { x: 0, y: 0, z: 10 },
  });
  assert.equal(r.behind, true);
  assert.equal(r.x, null);
  assert.equal(r.y, null);
  assert.equal(r.ndc, null);
  assert.equal(r.depth, -10);
  // Exactly on the camera plane is degenerate too.
  const onPlane: proj.WorldToScreenResult = proj.worldToScreen({
    cameraCFrame: IDENTITY, fovYDegrees: 90, viewport: VP, world: { x: 5, y: 0, z: 0 },
  });
  assert.equal(onPlane.behind, true);
  assert.equal(onPlane.x, null);
});

test("worldToScreen: translated camera + matrixRows [right, up, back] form agree with axes form", () => {
  const cam: proj.CameraCFrameLike = {
    position: { x: 100, y: 50, z: 20 },
    matrixRows: [
      { x: 1, y: 0, z: 0 },
      { x: 0, y: 1, z: 0 },
      { x: 0, y: 0, z: 1 },
    ],
  };
  const r: proj.WorldToScreenResult = proj.worldToScreen({
    cameraCFrame: cam, fovYDegrees: 70, viewport: VP, world: { x: 100, y: 50, z: -80 },
  });
  assert.equal(r.behind, false);
  closeTo(r.x, 960, 1e-9, "matrixRows center x");
  closeTo(r.y, 540, 1e-9, "matrixRows center y");
  assert.equal(r.depth, 100);
});

test("worldToScreen: rotated camera (looking +X) projects accordingly", () => {
  // Camera at origin looking +X: right = -Z? Use right=(0,0,-1)?? Hand-check:
  // look=(1,0,0), up=(0,1,0) => right should satisfy right x up = look? cross(right, up)=look
  // => right = (0,0,-1): cross((0,0,-1),(0,1,0)) = (0*0-(-1)*1, (-1)*0-0*0, 0*1-0*0) = (1,0,0). Good.
  const cam: proj.CameraCFrameLike = {
    position: { x: 0, y: 0, z: 0 },
    rightVector: { x: 0, y: 0, z: -1 },
    upVector: { x: 0, y: 1, z: 0 },
    lookVector: { x: 1, y: 0, z: 0 },
  };
  const center: proj.WorldToScreenResult = proj.worldToScreen({
    cameraCFrame: cam, fovYDegrees: 90, viewport: VP, world: { x: 10, y: 0, z: 0 },
  });
  closeTo(center.x, 960, 1e-9, "rotated center x");
  closeTo(center.y, 540, 1e-9, "rotated center y");
  // World -Z is camera-right for this orientation -> x > center.
  const rightPt: proj.WorldToScreenResult = proj.worldToScreen({
    cameraCFrame: cam, fovYDegrees: 90, viewport: VP, world: { x: 10, y: 0, z: -10 },
  });
  assert.ok(rightPt.x !== null && rightPt.x > 960, `expected right-of-center, got ${rightPt.x}`);
  const behindPt: proj.WorldToScreenResult = proj.worldToScreen({
    cameraCFrame: cam, fovYDegrees: 90, viewport: VP, world: { x: -5, y: 0, z: 0 },
  });
  assert.equal(behindPt.behind, true);
});

test("worldToScreen: lookVector-only camera derives right/up (identity orientation)", () => {
  const cam: proj.CameraCFrameLike = {
    position: { x: 0, y: 0, z: 0 },
    lookVector: { x: 0, y: 0, z: -1 },
  };
  const axes: { right: proj.Vec3; up: proj.Vec3; look: proj.Vec3 } = proj.resolveCameraAxes(cam);
  closeTo(axes.right.x, 1, 1e-12, "derived right.x");
  closeTo(axes.right.y, 0, 1e-12, "derived right.y");
  closeTo(axes.up.y, 1, 1e-12, "derived up.y");
  const r: proj.WorldToScreenResult = proj.worldToScreen({
    cameraCFrame: cam, fovYDegrees: 90, viewport: VP, world: { x: 10, y: 0, z: -10 },
  });
  assert.ok(r.x !== null && r.x > 960);
});

test("screenToWorldRay: center pixel -> look direction; corner -> normalized frustum dir; round-trip", () => {
  const center: proj.ScreenToWorldRayResult = proj.screenToWorldRay({
    screenX: 960, screenY: 540, cameraCFrame: IDENTITY, fovYDegrees: 90, viewport: VP,
  });
  assert.deepEqual(center.origin, { x: 0, y: 0, z: 0 });
  closeTo(center.direction.x, 0, 1e-12, "center dir x");
  closeTo(center.direction.y, 0, 1e-12, "center dir y");
  closeTo(center.direction.z, -1, 1e-12, "center dir z");

  const corner: proj.ScreenToWorldRayResult = proj.screenToWorldRay({
    screenX: 1920, screenY: 0, cameraCFrame: IDENTITY, fovYDegrees: 90, viewport: VP, distance: 10,
  });
  // ndc=(1,1): dir = normalize(look + right*aspect + up*1), aspect=16/9.
  const raw: proj.Vec3 = { x: 16 / 9, y: 1, z: -1 };
  const len: number = Math.sqrt(raw.x * raw.x + raw.y * raw.y + raw.z * raw.z);
  closeTo(corner.direction.x, raw.x / len, 1e-12, "corner dir x");
  closeTo(corner.direction.y, raw.y / len, 1e-12, "corner dir y");
  closeTo(corner.direction.z, raw.z / len, 1e-12, "corner dir z");
  assert.ok(corner.point !== undefined);
  closeTo(corner.point.x, (raw.x / len) * 10, 1e-9, "corner point x at distance 10");

  // Round-trip: ray at distance 10 from center-right pixel projects back there.
  const px: proj.ScreenToWorldRayResult = proj.screenToWorldRay({
    screenX: 1440, screenY: 270, cameraCFrame: IDENTITY, fovYDegrees: 90, viewport: VP, distance: 25,
  });
  assert.ok(px.point !== undefined);
  const back: proj.WorldToScreenResult = proj.worldToScreen({
    cameraCFrame: IDENTITY, fovYDegrees: 90, viewport: VP, world: px.point,
  });
  closeTo(back.x, 1440, 1e-6, "round-trip x");
  closeTo(back.y, 270, 1e-6, "round-trip y");
});

test("validation: bad fov/viewport/vectors throw RangeError; alias export exists", () => {
  assert.throws(() => proj.worldToScreen({
    cameraCFrame: IDENTITY, fovYDegrees: 180, viewport: VP, world: { x: 0, y: 0, z: -1 },
  }), RangeError);
  assert.throws(() => proj.worldToScreen({
    cameraCFrame: IDENTITY, fovYDegrees: 90, viewport: { width: 0, height: 10 }, world: { x: 0, y: 0, z: -1 },
  }), RangeError);
  assert.throws(() => proj.worldToScreen({
    cameraCFrame: { position: { x: 0, y: 0, z: 0 } }, fovYDegrees: 90, viewport: VP, world: { x: 0, y: 0, z: -1 },
  }), RangeError);
  assert.throws(() => proj.screenToWorldRay({
    screenX: Number.NaN, screenY: 0, cameraCFrame: IDENTITY, fovYDegrees: 90, viewport: VP,
  }), RangeError);
  assert.equal(proj.projectWorldToScreen, proj.worldToScreen);
});

test("screen_to_world round-trip: world -> pixel -> ray point at |world-origin| recovers the world point", () => {
  const cases: Array<{ camera: proj.CameraCFrameLike; world: proj.Vec3; fov: number }> = [
    { camera: IDENTITY, world: { x: 5, y: -3, z: -20 }, fov: 90 },
    { camera: IDENTITY, world: { x: -7, y: 4, z: -12 }, fov: 70 },
    {
      camera: {
        position: { x: 100, y: 50, z: 20 },
        rightVector: { x: 0, y: 0, z: -1 },
        upVector: { x: 0, y: 1, z: 0 },
        lookVector: { x: 1, y: 0, z: 0 },
      },
      world: { x: 130, y: 55, z: 8 },
      fov: 80,
    },
  ];
  for (const c of cases) {
    const px: proj.WorldToScreenResult = proj.worldToScreen({
      cameraCFrame: c.camera, fovYDegrees: c.fov, viewport: VP, world: c.world,
    });
    assert.equal(px.behind, false, `world point in front: ${JSON.stringify(c.world)}`);
    assert.ok(px.x !== null && px.y !== null, "pixel present");
    const dx: number = c.world.x - c.camera.position.x;
    const dy: number = c.world.y - c.camera.position.y;
    const dz: number = c.world.z - c.camera.position.z;
    const dist: number = Math.sqrt(dx * dx + dy * dy + dz * dz);
    const ray: proj.ScreenToWorldRayResult = proj.screenToWorldRay({
      screenX: px.x!, screenY: px.y!, cameraCFrame: c.camera, fovYDegrees: c.fov, viewport: VP, distance: dist,
    });
    assert.ok(ray.point !== undefined, "distance yields a point");
    closeTo(ray.point!.x, c.world.x, 1e-6, "round-trip world x");
    closeTo(ray.point!.y, c.world.y, 1e-6, "round-trip world y");
    closeTo(ray.point!.z, c.world.z, 1e-6, "round-trip world z");
    closeTo(ray.origin.x, c.camera.position.x, 1e-12, "ray origin is camera x");
    closeTo(ray.origin.y, c.camera.position.y, 1e-12, "ray origin is camera y");
    closeTo(ray.origin.z, c.camera.position.z, 1e-12, "ray origin is camera z");
    // Inverse direction again: projecting the ray point returns the pixel.
    const back: proj.WorldToScreenResult = proj.worldToScreen({
      cameraCFrame: c.camera, fovYDegrees: c.fov, viewport: VP, world: ray.point!,
    });
    closeTo(back.x, px.x!, 1e-6, "world_to_screen(screenToWorldRay(p)) x");
    closeTo(back.y, px.y!, 1e-6, "world_to_screen(screenToWorldRay(p)) y");
  }
});
