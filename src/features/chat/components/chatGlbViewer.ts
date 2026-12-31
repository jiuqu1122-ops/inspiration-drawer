import {
  ACESFilmicToneMapping, Box3, Color, DirectionalLight, Group, HemisphereLight, LoadingManager, PerspectiveCamera,
  DoubleSide, LinearMipmapLinearFilter, Mesh, MeshDepthMaterial, OrthographicCamera, PCFShadowMap, PlaneGeometry,
  PMREMGenerator, Scene, ShaderMaterial, Sphere, Texture, Vector3, WebGLRenderer, WebGLRenderTarget,
  type BufferGeometry, type InstancedMesh, type Material, type Object3D, type SkinnedMesh,
} from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { chatModelAssetUrl } from './chatGlbAsset';
import { createDirect3dmPreview } from './direct3dmPreview';

export type ModelView = 'perspective' | 'front' | 'right' | 'top';
type CameraState = { position: number[]; target: number[]; direction: number[] };
export type ChatModelViewer = {
  reset: (view?: ModelView) => void;
  cameraState: () => CameraState;
  names: string[];
  showThrough: (count: number) => void;
};

const embeddedData = /^data:(?:application\/(?:octet-stream|gltf-buffer)|image\/(?:png|jpeg|webp|avif));base64,/i;
const externalResource = '仅支持资源已嵌入文件的 GLB 模型。';

export function parseChatGlb(bytes: ArrayBuffer) {
  const header = new DataView(bytes);
  if (bytes.byteLength < 20 || header.getUint32(0) !== 0x676c5446
    || header.getUint32(4, true) !== 2 || header.getUint32(8, true) !== bytes.byteLength) {
    throw new Error('文件不是完整的 GLB 2.0 模型。');
  }
  const manager = new LoadingManager();
  manager.setURLModifier(url => {
    // Only the loader may create blob URLs for images in a binary bufferView.
    if (url.startsWith('blob:') || embeddedData.test(url)) return url;
    throw new Error(externalResource);
  });
  const loader = new GLTFLoader(manager);
  loader.register(parser => {
    // Inspect the same JSON the loader decoded, before it resolves dependencies.
    for (const resource of [...(parser.json.buffers ?? []), ...(parser.json.images ?? [])]) {
      if (resource.uri !== undefined && (typeof resource.uri !== 'string' || !embeddedData.test(resource.uri))) {
        throw new Error(externalResource);
      }
    }
    return { name: 'chat-self-contained' };
  });
  return loader.parseAsync(bytes, '');
}

function disposeModel(scenes: Object3D[]) {
  const geometries = new Set<BufferGeometry>();
  const materials = new Set<Material>();
  const textures = new Set<Texture>();
  const bitmaps = new Set<ImageBitmap>();
  for (const scene of scenes) scene.traverse(object => {
    const mesh = object as Mesh;
    if (mesh.geometry) geometries.add(mesh.geometry);
    if (mesh.material) for (const material of [mesh.material].flat()) materials.add(material);
    if ((mesh as SkinnedMesh).isSkinnedMesh) (mesh as SkinnedMesh).skeleton.dispose();
    if ((mesh as InstancedMesh).isInstancedMesh) (mesh as InstancedMesh).dispose();
  });
  for (const material of materials) {
    for (const value of Object.values(material)) if (value instanceof Texture) textures.add(value);
    material.dispose();
  }
  for (const texture of textures) {
    if (typeof ImageBitmap !== 'undefined' && texture.image instanceof ImageBitmap) bitmaps.add(texture.image);
    texture.dispose();
  }
  for (const bitmap of bitmaps) bitmap.close();
  for (const geometry of geometries) geometry.dispose();
}

function studioReflections(renderer: WebGLRenderer) {
  const studio = new RoomEnvironment();
  const generator = new PMREMGenerator(renderer);
  try {
    return generator.fromScene(studio, 0.03, 0.1, 100, { size: 128 });
  } finally {
    generator.dispose();
    studio.dispose();
  }
}

// Build the contact mask from the actual underside, once per assembly step.
// The shadow plane has no depth writes and is invisible when viewed from below.
function createContactShadow(renderer: WebGLRenderer, scene: Scene, floor: number) {
  const mask = new WebGLRenderTarget(512, 512, { generateMipmaps: true, minFilter: LinearMipmapLinearFilter });
  const depth = new MeshDepthMaterial({ side: DoubleSide });
  const camera = new OrthographicCamera(-1.4, 1.4, 1.4, -1.4, 0.01, 0.45);
  camera.position.set(0, floor - 0.01, 0);
  camera.up.set(0, 0, 1);
  camera.lookAt(0, floor, 0);
  const material = new ShaderMaterial({
    uniforms: { footprint: { value: mask.texture } }, transparent: true, depthWrite: false,
    vertexShader: `
      varying vec2 coord;
      void main() {
        coord = vec2(uv.x, 1.0 - uv.y);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: `
      uniform sampler2D footprint;
      varying vec2 coord;
      float softMask(vec2 p, float level) {
        float radius = exp2(level) / 512.0;
        float sum = 4.0 * textureLod(footprint, p, level).r;
        for (int i = 0; i < 8; ++i) {
          float angle = float(i) * 0.785398;
          sum += textureLod(footprint, p + radius * vec2(cos(angle), sin(angle)), level).r;
        }
        return sum / 12.0;
      }
      void main() {
        float strength = 0.45 * softMask(coord, 1.7) + 0.28 * softMask(coord - vec2(0.012, 0.008), 4.05);
        gl_FragColor = vec4(0.065, 0.055, 0.045, strength);
        #include <colorspace_fragment>
      }`,
  });
  const shadow = new Mesh(new PlaneGeometry(2.8, 2.8), material);
  shadow.rotation.x = -Math.PI / 2;
  shadow.position.y = floor - 0.0005;
  scene.add(shadow);
  return {
    refresh() {
      const background = scene.background;
      const target = renderer.getRenderTarget();
      try {
        shadow.visible = false;
        scene.background = new Color(0);
        scene.overrideMaterial = depth;
        renderer.shadowMap.enabled = false;
        renderer.setRenderTarget(mask);
        renderer.render(scene, camera);
      } finally {
        renderer.setRenderTarget(target);
        renderer.shadowMap.enabled = true;
        renderer.shadowMap.needsUpdate = true;
        scene.background = background;
        scene.overrideMaterial = null;
        shadow.visible = true;
      }
    },
    dispose() {
      shadow.geometry.dispose();
      material.dispose();
      depth.dispose();
      mask.dispose();
    },
  };
}

async function loadGlb(path: string, signal: AbortSignal) {
  const url = chatModelAssetUrl(path, 'glb');
  if (!url) throw new Error('无法读取此本地 GLB 文件。');
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error('无法读取模型，请检查原文件是否仍在。');
  const bytes = await response.arrayBuffer();
  signal.throwIfAborted();
  return parseChatGlb(bytes);
}

export async function openChatGlb(canvas: HTMLCanvasElement, path: string, signal: AbortSignal, directPlan?: unknown, resume?: CameraState): Promise<ChatModelViewer> {
  signal.throwIfAborted();
  const direct = directPlan === undefined ? undefined : createDirect3dmPreview(directPlan);
  if (direct) direct.scene.rotation.x = -Math.PI / 2;
  const model = direct ? { scene: direct.scene, scenes: [direct.scene] } : await loadGlb(path, signal);
  let renderer: WebGLRenderer | undefined;
  let controls: OrbitControls | undefined;
  let observer: ResizeObserver | undefined;
  let reflections: WebGLRenderTarget | undefined;
  let contact: ReturnType<typeof createContactShadow> | undefined;
  const key = new DirectionalLight(direct ? 0xfff7ed : 0xffffff, direct ? 2.55 : 1.4);
  const rim = direct ? new DirectionalLight(0xfffcf4, 1.05) : undefined;
  const dispose = () => {
    observer?.disconnect();
    controls?.dispose();
    key.shadow.dispose();
    rim?.shadow.dispose();
    contact?.dispose();
    disposeModel(model.scenes);
    reflections?.dispose();
    renderer?.dispose();
    renderer?.forceContextLoss();
  };
  try {
    signal.throwIfAborted();
    const box = new Box3().setFromObject(model.scene, !!direct);
    const bounds = box.getBoundingSphere(new Sphere());
    if (!Number.isFinite(bounds.radius) || bounds.radius <= 0) throw new Error('模型中没有可显示的几何体。');
    const subject = new Group();
    subject.add(model.scene);
    subject.scale.setScalar(1 / bounds.radius);
    subject.position.copy(bounds.center).multiplyScalar(-1 / bounds.radius);
    const scene = new Scene();
    scene.background = new Color(direct ? 0xf9f8f5 : 0x55616c);
    scene.environmentIntensity = direct ? 0.39 : 0.8;
    scene.add(subject, new HemisphereLight(0xffffff, direct ? 0xe7ddcb : 0x88939e, direct ? 0.25 : 0.35));
    if (rim) {
      key.position.set(-3, 5, 2.5);
      rim.position.set(2, 3, -3);
      for (const light of [key, rim]) {
        light.castShadow = true;
        Object.assign(light.shadow.camera, { left: -1.1, right: 1.1, top: 1.1, bottom: -1.1, near: 3, far: 10 });
        light.shadow.camera.updateProjectionMatrix();
        light.shadow.mapSize.set(1024, 1024);
        light.shadow.bias = -0.00015;
        light.shadow.normalBias = 0.002;
        light.shadow.radius = 6;
      }
      const fill = new DirectionalLight(0xe5f0ff, 0.48);
      fill.position.set(4, 1, 2);
      scene.add(rim, fill);
    } else key.position.set(-3, 4, -2);
    scene.add(key);
    const camera = new PerspectiveCamera(direct ? 27 : 36, 1, 0.01, 100);
    renderer = new WebGLRenderer({ canvas, antialias: true, alpha: false });
    renderer.setPixelRatio(Math.min(Math.max(window.devicePixelRatio || 1, direct ? 1.5 : 1), 2));
    renderer.toneMapping = ACESFilmicToneMapping;
    renderer.toneMappingExposure = direct ? 0.95 : 0.9;
    reflections = studioReflections(renderer);
    scene.environment = reflections.texture;
    if (direct) {
      renderer.shadowMap.type = PCFShadowMap;
      renderer.shadowMap.autoUpdate = false;
      contact = createContactShadow(renderer, scene, (box.min.y - bounds.center.y) / bounds.radius);
      contact.refresh();
    }
    const orbit = controls = new OrbitControls(camera, canvas);
    orbit.enablePan = false;
    orbit.minDistance = 0.2;
    orbit.maxDistance = 80;
    const directions = {
      perspective: (direct ? new Vector3(1, 1.03, 1.65) : new Vector3(1, 1.15, 1.35)).normalize(),
      front: new Vector3(0, 0, 1),
      right: new Vector3(1, 0, 0),
      top: new Vector3(0, 1, 1e-6).normalize(),
    };
    let direction = directions.perspective;
    const corners: Vector3[] = [];
    for (const x of [box.min.x, box.max.x]) for (const y of [box.min.y, box.max.y]) for (const z of [box.min.z, box.max.z]) {
      corners.push(new Vector3(x, y, z).sub(bounds.center).divideScalar(bounds.radius));
    }
    const render = () => renderer!.render(scene, camera);
    const fitDistance = (target?: Vector3) => {
      const slope = Math.tan(camera.fov * Math.PI / 360);
      const right = new Vector3().crossVectors(camera.up, direction).normalize();
      const up = new Vector3().crossVectors(direction, right);
      if (direct) {
        // Fit the actual projected parts, not the empty corners of a rotated
        // assembly's world box. Include depth so no part clips in perspective.
        const sy = slope / 1.19, sx = sy * camera.aspect;
        let left = Infinity, bottom = Infinity, top = -Infinity, edge = -Infinity;
        const point = new Vector3();
        subject.updateMatrixWorld();
        for (const part of direct.scene.children) {
          const position = (part as Mesh).geometry.getAttribute('position');
          for (let i = 0; i < position.count; i++) {
            point.fromBufferAttribute(position, i).applyMatrix4(part.matrixWorld);
            const x = point.dot(right), y = point.dot(up), depth = point.dot(direction);
            left = Math.min(left, x - depth * sx);
            edge = Math.max(edge, x + depth * sx);
            bottom = Math.min(bottom, y - depth * sy);
            top = Math.max(top, y + depth * sy);
          }
        }
        target?.copy(right).multiplyScalar((left + edge) / 2).addScaledVector(up, (bottom + top) / 2);
        return Math.max((edge - left) / (2 * sx), (top - bottom) / (2 * sy), 1.04);
      }
      return Math.max(...corners.map(p => p.dot(direction) + Math.max(
        Math.abs(p.dot(right)) / (slope * camera.aspect), Math.abs(p.dot(up)) / slope,
      ))) * 1.12;
    };
    const reset = (view: ModelView = 'perspective') => {
      direction = directions[view];
      orbit.target.set(0, 0, 0);
      camera.position.copy(direction).multiplyScalar(fitDistance(orbit.target)).add(orbit.target);
      orbit.update();
      render();
    };
    const resize = () => {
      const width = canvas.clientWidth, height = canvas.clientHeight;
      if (!width || !height) return;
      const oldFit = fitDistance();
      camera.aspect = width / height;
      camera.updateProjectionMatrix();
      camera.position.sub(orbit.target).multiplyScalar(fitDistance() / oldFit).add(orbit.target);
      renderer!.setSize(width, height, false);
      render();
    };
    resize();
    if (resume) {
      direction = new Vector3().fromArray(resume.direction);
      orbit.target.fromArray(resume.target);
      camera.position.fromArray(resume.position);
      orbit.update();
      render();
    } else reset();
    orbit.addEventListener('change', render);
    observer = new ResizeObserver(resize);
    observer.observe(canvas);
    signal.addEventListener('abort', dispose, { once: true });
    return {
      reset, names: direct?.names ?? [],
      cameraState: () => ({
        position: camera.position.toArray(), target: orbit.target.toArray(), direction: direction.toArray(),
      }),
      showThrough(count) {
        if (!direct || signal.aborted) return;
        direct.showThrough(count);
        contact?.refresh();
        render();
      },
    };
  } catch (error) {
    dispose();
    throw error;
  }
}
