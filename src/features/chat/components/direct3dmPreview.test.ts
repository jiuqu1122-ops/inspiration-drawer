import { Box3, Mesh, MeshStandardMaterial, Raycaster, Vector3, type Object3D } from 'three';
import { describe, expect, it } from 'vitest';
import { createDirect3dmPreview } from './direct3dmPreview';

const points = [[0, 0], [40, 0], [40, 30], [0, 30]];
const holes = [[[2, 2], [18, 2], [18, 28], [2, 28]], [[22, 2], [38, 2], [38, 28], [22, 28]]];
const profile = { type: 'extrude', points, holes, height: 12 };
const box = { type: 'box', size: [12, 7, 3] };

function heightAt(object: Object3D, x: number, y: number) {
  const ray = new Raycaster(new Vector3(x, y, 100), new Vector3(0, 0, -1));
  return ray.intersectObject(object, false)[0]?.point.z;
}

describe('direct 3DM parameter preview', () => {
  it('keeps through holes, floors and walls distinct in the interactive geometry', () => {
    const { scene } = createDirect3dmPreview({ units: 'mm', objects: [
      profile, { ...profile, floor: 2 }, { type: 'cylinder', radius: 10, height: 12, innerRadius: 7 },
    ] });
    const [through, pocket, sleeve] = scene.children;
    for (const x of [9, 32]) {
      expect(heightAt(through, x, 17)).toBeUndefined();
      expect(heightAt(pocket, x, 17)).toBeCloseTo(2);
    }
    expect(heightAt(pocket, 20, 17)).toBeCloseTo(12);
    expect(heightAt(through, 1, 17)).toBeCloseTo(12);
    expect(heightAt(sleeve, 1, 1)).toBeUndefined();
    expect(heightAt(sleeve, 7, 4)).toBeCloseTo(12);
  });

  it('uses local pivots before translations and shows cumulative parts without changing the final assembly', () => {
    const { scene, names, showThrough } = createDirect3dmPreview({ objects: [
      { ...box, layer: '底座', name: '装配件', rotate: { axis: [0, 0, 3], degrees: 90, pivot: [2, 0, 0] }, move: [5, 2, 1] },
      { type: 'sphere', radius: 2 }, { type: 'cone', radius: 3, height: 12, topRadius: 2 },
      { type: 'polyline', points, closed: true }, { type: 'polyline', points },
    ] });
    expect(names[0]).toEqual('装配件');
    expect(scene.children[0].userData.layer).toEqual('底座');
    const bounds = new Box3().setFromObject(scene.children[0]);
    expect(bounds.min.distanceTo(new Vector3(0, 0, 1))).toBeLessThan(1e-6);
    expect(bounds.max.distanceTo(new Vector3(7, 12, 4))).toBeLessThan(1e-6);
    expect(scene.children.map(child => child.type)).toEqual(['Mesh', 'Mesh', 'Mesh', 'LineLoop', 'Line']);
    const visibility = () => scene.children.map(child => child.visible);
    expect(visibility().every(Boolean)).toBe(true);
    showThrough(2);
    expect(visibility()).toEqual([true, true, false, false, false]);
    showThrough(names.length);
    expect(visibility().every(Boolean)).toBe(true);
    expect(new Box3().setFromObject(scene.children[0]).equals(bounds)).toBe(true);
  });

  it('rejects corrupt saved plans using the same limits as the writer', () => {
    for (const plan of [{ objects: Array(129).fill(box) }, { objects: [{ ...box, move: [1, NaN, 2] }] },
      { objects: [{ ...profile, floor: 15 }] }, { objects: [{ ...profile, script: 'unknown' }] }]) {
      expect(() => createDirect3dmPreview(plan)).toThrow('RHINO_DIRECT_3DM');
    }
  });

  it('preserves object color and the same PBR finish parameters as the verified Rhino materials', () => {
    const { scene } = createDirect3dmPreview({ objects: [
      { ...box, color: '#C29147', material: 'metal' }, { ...box, color: '#C29147', material: 'plastic' },
      { ...box, material: 'rubber' }, box,
    ] });
    scene.children.forEach((part, index) => {
      if (!(part instanceof Mesh) || !(part.material instanceof MeshStandardMaterial)) throw new Error('expected a PBR mesh');
      expect(part.material.color.getHexString()).toBe(['c29147', 'c29147', '3b4348', 'dddcd5'][index]);
      expect(part.material.metalness).toBe([0.87, 0, 0, 0.035][index]);
      expect(part.material.roughness).toBe([0.29, 0.54, 0.84, 0.36][index]);
      expect(part.castShadow && part.receiveShadow).toBe(true);
    });
  });
});
