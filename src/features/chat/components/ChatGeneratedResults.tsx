import { useLayoutEffect, useRef, useState, type ComponentProps } from 'react';
import type { ChatGeneratedMedia } from '../model/chatTypes';
import { ChatGeneratedImageCard } from './ChatGeneratedImageCard';
import { GalleryThumbnail } from './ChatImageGallery';
import { useImagePreviewWindow } from './useImagePreviewWindow';

type Props = Omit<ComponentProps<typeof ChatGeneratedImageCard>, 'media' | 'thumbnails' | 'onPreview'> & {
  media: ChatGeneratedMedia[];
  onPreview?: (image: ChatGeneratedMedia, related?: ChatGeneratedMedia[]) => void;
};

// Keep a scrollable slot for offscreen items, without mounting their image decoders.
function Thumbnail({ image }: { image: ChatGeneratedMedia }) {
  const { container, active } = useImagePreviewWindow<HTMLSpanElement>();
  return <span ref={container}>{active && <GalleryThumbnail image={image} />}</span>;
}

function ImageSet({ media, onPreview, ...actions }: Props) {
  const [selection, select] = useState<string>();
  const { container, active, placeholder } = useImagePreviewWindow<HTMLDivElement>();
  const rail = useRef<HTMLElement>(null);
  const selected = media.find(item => item.id === selection) ?? media[0];
  useLayoutEffect(() => {
    const list = rail.current;
    if (!list || typeof ResizeObserver === 'undefined') return;
    // Keep the chosen item visible after resizing or returning from an offscreen
    // placeholder. Scrolling this rail must not move the entire conversation.
    const reveal = () => {
      const current = list.querySelector('button[aria-pressed="true"]')?.getBoundingClientRect();
      if (!current) return;
      const box = list.getBoundingClientRect();
      if (current.top < box.top) list.scrollTop -= box.top - current.top;
      else if (current.bottom > box.bottom) list.scrollTop += current.bottom - box.bottom;
    };
    const observer = new ResizeObserver(reveal);
    observer.observe(list);
    return () => observer.disconnect();
  }, [active, selected.id]);
  return <div className="chat-image-set-container" ref={container}
    style={!active ? { minHeight: placeholder?.height ?? 180 } : undefined}>
    {active && <ChatGeneratedImageCard {...actions} media={selected}
      onPreview={onPreview && (current => onPreview(current, media.map(item => item === selected ? current : item)))}
      thumbnails={<nav ref={rail} className="chat-image-set__rail" aria-label="本轮生成图片">
        {media.map((image, index) => <button key={image.id} type="button"
          aria-label={`查看第 ${index + 1} 张，共 ${media.length} 张`} aria-pressed={image === selected}
          title={image.name || `图片 ${index + 1}`}
          onClick={() => select(image.id)}
          onKeyDown={event => {
            const next = event.key === 'ArrowDown' ? index + 1 : event.key === 'ArrowUp' ? index - 1
              : event.key === 'Home' ? 0 : event.key === 'End' ? media.length - 1 : undefined;
            if (next === undefined) return;
            event.preventDefault();
            if (!media[next]) return;
            select(media[next].id);
            rail.current?.querySelectorAll('button')[next]?.focus();
          }}>
          <Thumbnail image={image} />
        </button>)}
      </nav>} />}
  </div>;
}

// Collect across calls in this reply only. Videos keep their own playback controls.
export function ChatGeneratedResults({ media, ...actions }: Props) {
  const images = media.filter(item => item.type === 'image');
  return <>{media.map(item => {
    if (images.length > 1 && item.type === 'image') {
      return item === images[0] ? <ImageSet key="images" {...actions} media={images} /> : null;
    }
    return <ChatGeneratedImageCard key={item.id} {...actions} media={item} />;
  })}</>;
}
