import { useState, type DragEventHandler } from 'react';
import { canvasImagePreviewSources } from '../canvasOutputCache';

type Props = {
  preview: string;
  display: string;
  resolveResult: () => string | null;
  label: string;
  onDragStart: DragEventHandler<HTMLImageElement>;
};

export function CanvasOutputImage({ preview, display, resolveResult, label, onDragStart }: Props) {
  const [fallback, setFallback] = useState<{ preview: string; display: string; source: string } | null>(null);
  const source = fallback?.preview === preview && fallback.display === display ? fallback.source : preview;
  if (!source) {
    return (
      <span className="flex h-full flex-col items-center justify-center gap-1 text-xs">
        暂时无法加载预览
        <button
          type="button"
          data-no-drag="true"
          className="rounded-md px-2 py-1 font-semibold underline"
          onPointerDown={event => event.stopPropagation()}
          onKeyDown={event => event.stopPropagation()}
          onClick={event => {
            event.stopPropagation();
            setFallback(null);
          }}
        >
          重新加载预览
        </button>
      </span>
    );
  }
  return (
    <img
      src={source}
      alt={label}
      loading="lazy"
      decoding="async"
      referrerPolicy="no-referrer"
      className="h-full w-full object-contain"
      draggable={false}
      onDragStart={onDragStart}
      onError={() => {
        const candidates = canvasImagePreviewSources(preview, display, resolveResult());
        const index = candidates.indexOf(source);
        setFallback({ preview, display, source: index < 0 ? '' : candidates[index + 1] || '' });
      }}
    />
  );
}
