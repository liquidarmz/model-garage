import type { Vec3 } from './mesh';

/** Column-major 4x4 matrix. */
export type Mat4 = number[];

export const IDENTITY: Mat4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

export function mulMat(a: Mat4, b: Mat4): Mat4 {
  const o = new Array(16).fill(0);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) o[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k];
  return o;
}

/** Inverse of a rotation + move. */
export function invRigid(m: Mat4): Mat4 {
  const t: Vec3 = [m[12], m[13], m[14]];
  const d = (c: number) => -(m[c * 4] * t[0] + m[c * 4 + 1] * t[1] + m[c * 4 + 2] * t[2]);
  return [m[0], m[4], m[8], 0, m[1], m[5], m[9], 0, m[2], m[6], m[10], 0, d(0), d(1), d(2), 1];
}

export function mapPoint(m: Mat4, p: Vec3): Vec3 {
  return [0, 1, 2].map((k) => m[k] * p[0] + m[4 + k] * p[1] + m[8 + k] * p[2] + m[12 + k]) as Vec3;
}

export function mapDir(m: Mat4, p: Vec3): Vec3 {
  return [0, 1, 2].map((k) => m[k] * p[0] + m[4 + k] * p[1] + m[8 + k] * p[2]) as Vec3;
}

export function moveBy(d: Vec3): Mat4 {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, d[0], d[1], d[2], 1];
}

/** Turn by `angle` radians about a unit axis through `at`. */
export function turnAbout(axis: Vec3, angle: number, at: Vec3): Mat4 {
  const [x, y, z] = axis, s = Math.sin(angle), c = Math.cos(angle), t = 1 - c;
  const r: Mat4 = [
    t * x * x + c, t * x * y + s * z, t * x * z - s * y, 0,
    t * x * y - s * z, t * y * y + c, t * y * z + s * x, 0,
    t * x * z + s * y, t * y * z - s * x, t * z * z + c, 0,
    0, 0, 0, 1,
  ];
  const q = mapDir(r, at);
  r[12] = at[0] - q[0]; r[13] = at[1] - q[1]; r[14] = at[2] - q[2];
  return r;
}
