import {
  ACESFilmicToneMapping, Box3, Color, DirectionalLight, Group, HemisphereLight, LoadingManager, PerspectiveCamera,
  PMREMGenerator, Scene, Sphere, Texture, Vector3, WebGLRenderer,
  type BufferGeometry, type InstancedMesh, type Material, type Mesh, type Object3D, type SkinnedMesh, type WebGLRenderTarget,
} from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { chatModelAssetUrl } from './chatGlbAsset';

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

export async function openChatGlb(canvas: HTMLCanvasElement, path: string, signal: AbortSignal) {
  const url = chatModelAssetUrl(path, 'glb');
  if (!url) throw new Error('无法读取此本地 GLB 文件。');
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error('无法读取模型，请检查原文件是否仍在。');
  const bytes = await response.arrayBuffer();
  signal.throwIfAborted();
  const model = await parseChatGlb(bytes);
  let renderer: WebGLRenderer | undefined;
  let controls: OrbitControls | undefined;
  let observer: ResizeObserver | undefined;
  let reflections: WebGLRenderTarget | undefined;
  const dispose = () => {
    observer?.disconnect();
    controls?.dispose();
    disposeModel(model.scenes);
    reflections?.dispose();
    renderer?.dispose();
    renderer?.forceContextLoss();
  };
  try {
    signal.throwIfAborted();
    const box = new Box3().setFromObject(model.scene);
    const bounds = box.getBoundingSphere(new Sphere());
    if (!Number.isFinite(bounds.radius) || bounds.radius <= 0) throw new Error('模型中没有可显示的几何体。');
    const subject = new Group();
    subject.add(model.scene);
    subject.scale.setScalar(1 / bounds.radius);
    subject.position.copy(bounds.center).multiplyScalar(-1 / bounds.radius);
    const scene = new Scene();
    scene.background = new Color(0x55616c);
    scene.environmentIntensity = 0.8;
    scene.add(subject, new HemisphereLight(0xffffff, 0x88939e, 0.35));
    const key = new DirectionalLight(0xffffff, 1.4);
    key.position.set(-3, 4, -2);
    scene.add(key);
    const camera = new PerspectiveCamera(36, 1, 0.01, 100);
    renderer = new WebGLRenderer({ canvas, antialias: true, alpha: false });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.toneMapping = ACESFilmicToneMapping;
    renderer.toneMappingExposure = 0.9;
    reflections = studioReflections(renderer);
    scene.environment = reflections.texture;
    const orbit = controls = new OrbitControls(camera, canvas);
    orbit.enablePan = false;
    orbit.minDistance = 0.2;
    orbit.maxDistance = 80;
    const direction = new Vector3(1, 1.15, 1.35).normalize();
    const right = new Vector3().crossVectors(camera.up, direction).normalize();
    const up = new Vector3().crossVectors(direction, right);
    const corners: Vector3[] = [];
    for (const x of [box.min.x, box.max.x]) for (const y of [box.min.y, box.max.y]) for (const z of [box.min.z, box.max.z]) {
      corners.push(new Vector3(x, y, z).sub(bounds.center).divideScalar(bounds.radius));
    }
    const render = () => renderer!.render(scene, camera);
    const fitDistance = () => {
      const slope = Math.tan(camera.fov * Math.PI / 360);
      return Math.max(...corners.map(p => p.dot(direction) + Math.max(
        Math.abs(p.dot(right)) / (slope * camera.aspect), Math.abs(p.dot(up)) / slope,
      ))) * 1.12;
    };
    const reset = () => {
      orbit.target.set(0, 0, 0);
      camera.position.copy(direction).multiplyScalar(fitDistance());
      orbit.update();
      render();
    };
    const resize = () => {
      const width = canvas.clientWidth, height = canvas.clientHeight;
      if (!width || !height) return;
      const oldFit = fitDistance();
      camera.aspect = width / height;
      camera.updateProjectionMatrix();
      camera.position.multiplyScalar(fitDistance() / oldFit);
      renderer!.setSize(width, height, false);
      render();
    };
    resize();
    reset();
    orbit.addEventListener('change', render);
    observer = new ResizeObserver(resize);
    observer.observe(canvas);
    signal.addEventListener('abort', dispose, { once: true });
    return reset;
  } catch (error) {
    dispose();
    throw error;
  }
}
