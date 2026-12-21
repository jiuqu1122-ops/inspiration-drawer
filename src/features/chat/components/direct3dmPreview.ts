import {
  BoxGeometry, BufferGeometry, CylinderGeometry, EdgesGeometry, ExtrudeGeometry, Float32BufferAttribute, Group,
  Line, LineBasicMaterial, LineLoop, LineSegments, Mesh, MeshStandardMaterial, Path, Shape, ShapeUtils,
  SphereGeometry, Vector2, Vector3, type Object3D,
} from 'three';
import { parseDirectPlan, type DirectObject } from '../../../../src-tauri/harness-host/features/rhino-direct-plan.mjs';

// Keep the model in Rhino coordinates (Z up). Only the viewer converts it to
// Three's camera convention, after all local pivots and moves have been applied.
function extrusion({ rings, height, floor = 0 }: Extract<DirectObject, { type: 'extrude' }>) {
  const contours = rings.map(points => points.map(([x, y]) => new Vector2(x, y)));
  const vertices: number[] = [];
  function cap(loops: Vector2[][], z: number, upwards: boolean) {
    const points = loops.flat();
    for (const [a, b, c] of ShapeUtils.triangulateShape(loops[0], loops.slice(1))) {
      for (const i of upwards ? [a, b, c] : [a, c, b]) vertices.push(points[i].x, points[i].y, z);
    }
  }
  cap(contours, height, true);
  if (floor) {
    cap([contours[0]], 0, false);
    for (const hole of contours.slice(1)) cap([hole], floor, true);
  } else cap(contours, 0, false);
  contours.forEach((ring, i) => {
    const z = i ? floor : 0;
    ring.forEach((a, j) => {
      const b = ring[(j + 1) % ring.length];
      vertices.push(a.x, a.y, z, b.x, b.y, z, b.x, b.y, height,
        a.x, a.y, z, b.x, b.y, height, a.x, a.y, height);
    });
  });
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new Float32BufferAttribute(vertices, 3));
  geometry.computeVertexNormals();
  return geometry;
}

function solidGeometry(part: Exclude<DirectObject, { type: 'polyline' }>) {
  switch (part.type) {
    case 'box': {
      const [x, y, z] = part.size;
      return new BoxGeometry(x, y, z).translate(x / 2, y / 2, z / 2);
    }
    case 'sphere': return new SphereGeometry(part.radius, 48, 32);
    case 'extrude': return extrusion(part);
    case 'cylinder':
    case 'cone': {
      if (part.type === 'cylinder' && part.innerRadius) {
        const shape = new Shape();
        shape.absarc(0, 0, part.radius, 0, 2 * Math.PI, false);
        shape.holes.push(new Path().absarc(0, 0, part.innerRadius, 0, 2 * Math.PI, true));
        return new ExtrudeGeometry(shape, { depth: part.height, bevelEnabled: false, curveSegments: 48 });
      }
      const top = part.type === 'cone' ? part.topRadius ?? 0 : part.radius;
      return new CylinderGeometry(top, part.radius, part.height, 96).rotateX(Math.PI / 2).translate(0, 0, part.height / 2);
    }
  }
}

function createPart(part: DirectObject): Object3D {
  if (part.type === 'polyline') {
    const geometry = new BufferGeometry().setFromPoints(part.rings[0].map(([x, y]) => new Vector3(x, y, 0)));
    const Stroke = part.closed ? LineLoop : Line;
    return new Stroke(geometry, new LineBasicMaterial({ color: part.color }));
  }
  const geometry = solidGeometry(part);
  const mesh = new Mesh(geometry, new MeshStandardMaterial({
    color: part.color, roughness: part.finish.roughness, metalness: part.finish.metalness,
    polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
  }));
  mesh.material.name = part.finish.name;
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  if (part.type !== 'sphere') mesh.add(new LineSegments(
    new EdgesGeometry(geometry, 18), new LineBasicMaterial({ color: 0x524e47, transparent: true, opacity: 0.16 }),
  ));
  return mesh;
}

export function createDirect3dmPreview(plan: unknown) {
  const parts = parseDirectPlan(plan);
  const scene = new Group();
  for (const part of parts) {
    const component = createPart(part);
    component.name = part.name;
    component.userData.layer = part.layer;
    component.position.set(...part.move);
    if (part.rotate) {
      const { axis, radians, pivot } = part.rotate;
      component.quaternion.setFromAxisAngle(new Vector3(...axis), radians);
      const center = new Vector3(...pivot);
      component.position.add(center).sub(center.applyQuaternion(component.quaternion));
    }
    scene.add(component);
  }
  return {
    scene,
    names: parts.map(part => part.name),
    showThrough(count: number) {
      if (!Number.isInteger(count) || count < 1 || count > parts.length) return;
      scene.children.forEach((part, index) => { part.visible = index < count; });
    },
  };
}
