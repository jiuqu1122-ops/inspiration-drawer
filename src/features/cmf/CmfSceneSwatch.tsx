import { useEffect, useRef } from 'react';
import { sceneTextureColor, type SceneTexture } from './cmfSceneTexture';
import { paintSceneSphere, sphereSize } from './cmfSceneSphere';
import './cmfSceneSwatch.css';

// Spread the first render of a large catalogue over multiple frames.
const visible = new Set<() => void>();
let frame = 0;
function paintVisible() {
  const start = performance.now();
  for (const draw of visible) {
    visible.delete(draw);
    draw();
    if (performance.now() - start > 6) break;
  }
  frame = visible.size ? requestAnimationFrame(paintVisible) : 0;
}

export function CmfSceneSwatch({ texture, hex, className }: { texture: SceneTexture; hex?: string; className?: string }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const color = sceneTextureColor(texture, hex);
  useEffect(() => {
    const node = canvas.current;
    if (!node) return;
    const paint = () => {
      const context = node.getContext('2d');
      if (!context) return;
      const image = context.createImageData(sphereSize, sphereSize);
      paintSceneSphere(image.data, texture, color);
      context.putImageData(image, 0, 0);
      node.style.backgroundColor = 'transparent';
      node.dataset.rendered = 'true';
    };
    if (typeof IntersectionObserver === 'undefined') {
      paint();
      return;
    }
    const observer = new IntersectionObserver(entries => {
      if (canvas.current === node && entries.some(entry => entry.isIntersecting)) {
        observer.disconnect();
        visible.add(paint);
        if (!frame) frame = requestAnimationFrame(paintVisible);
      }
    }, { rootMargin: '100px' });
    observer.observe(node);
    return () => { observer.disconnect(); visible.delete(paint); };
  }, [texture, color]);

  return <canvas key={texture + color} ref={canvas} width={sphereSize} height={sphereSize} aria-hidden="true"
    className={className ? 'cmf-scene-swatch ' + className : 'cmf-scene-swatch'} style={{ backgroundColor: color }} />;
}
