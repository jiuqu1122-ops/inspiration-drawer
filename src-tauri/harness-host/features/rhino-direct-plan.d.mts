type Vec3 = [number, number, number];
type Ring = [number, number][];

export type DirectObject = {
  layer: string;
  name: string;
  color: string;
  material: 'ceramic' | 'plastic' | 'metal' | 'rubber';
  finish: { name: string; roughness: number; metalness: number; shine: number; reflectivity: number };
  move: Vec3;
  rotate?: { axis: Vec3; radians: number; pivot: Vec3 };
} & (
  | { type: 'box'; size: Vec3 }
  | { type: 'sphere'; radius: number }
  | { type: 'cylinder'; radius: number; innerRadius?: number; height: number }
  | { type: 'cone'; radius: number; topRadius?: number; height: number }
  | { type: 'extrude'; rings: Ring[]; height: number; floor?: number }
  | { type: 'polyline'; rings: Ring[]; closed: boolean }
);

export function parseDirectPlan(plan: unknown): DirectObject[];
