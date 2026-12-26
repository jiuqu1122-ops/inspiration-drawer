// src/components/BufferItemCard.tsx
import React, { useState, useEffect, useRef } from 'react';
import { motion, AnimatePresence } from "framer-motion";
import {
  Tag, Star, FolderMinus, FolderOpen, Download, Copy,
  Check, Ellipsis, X, ShieldCheck, Film, Play, File as FileIcon, Link, StickyNote
} from 'lucide-react';
import { invoke, convertFileSrc } from '@tauri-apps/api/core';
import { saveResultAs as save } from '../features/settings/saveResultAs';
import { manualSaveError, saveOriginalImageAs } from '../features/manualImageDownload';
import {
  imageSourceToPngDataUrl,
  writeImageSourceToClipboard,
  writeLocalImageFileToClipboard,
} from '../features/imageClipboard';
import { shouldPreserveNativeTextCopy } from '../utils/clipboardShortcutRouting';
import { createDelayedHover } from '../features/drawer/delayedHover';
import { getImageListSource, getPreviewOriginalSource, getPreviewPlaceholderSource } from '../features/mediaSources';
import {
  getInspirationColorFamilyKey,
  getReliableInspirationAiTags,
} from '../features/appAgent/inspirationMemory/inspirationAnalysis';
import type { InspirationProfile } from '../features/appAgent/inspirationMemory/types';
import {
  getItemMediaDimensions,
  getMediaAspectRatio,
  normalizeMediaDimensions,
} from './drawer/mediaAspect';

const normalizeAiTextEntry = (value: unknown): string => {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const entry = value as Record<string, unknown>;
    const nestedValue = entry.name ?? entry.label ?? entry.title ?? entry.value ?? entry.color ?? entry.hex;
    return normalizeAiTextEntry(nestedValue);
  }

  const text = String(value ?? '').trim();
  return /^\[object\s.+\]$/i.test(text) ? '' : text;
};

const toValueList = (value: unknown): unknown[] => (
  Array.isArray(value)
    ? value
    : typeof value === 'string'
      ? /^(?:rgb|rgba|hsl|hsla)\s*\(/i.test(value.trim())
        ? [value]
        : value.split(/[,，、\n]/)
      : []
);

type AiColorSource = {
  label: string;
  value: string;
};

const toAiColorSource = (value: unknown): AiColorSource | null => {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const entry = value as Record<string, unknown>;
    const label = normalizeAiTextEntry(entry.name ?? entry.label ?? entry.title);
    const cssColor = normalizeAiTextEntry(entry.hex ?? entry.color ?? entry.value);
    if (!label && !cssColor) return null;
    return {
      label: label || cssColor,
      value: cssColor ? `${label} ${cssColor}`.trim() : label,
    };
  }

  const text = normalizeAiTextEntry(value);
  return text ? { label: text, value: text } : null;
};

const AI_COLOR_SWATCH_RULES: Array<[RegExp, string]> = [
  [/(?:米白|暖白|乳白|象牙|奶白|off[-\s]?white|ivory|cream)/i, '#eee8dc'],
  [/(?:玫瑰金|rose\s*gold)/i, '#c88f83'],
  [/(?:黄铜|青铜|铜色|brass|bronze|copper)/i, '#a97945'],
  [/(?:炭黑|碳黑|墨黑|曜石|煤黑|黑色|黑|charcoal|graphite|black)/i, '#2b2b2a'],
  [/(?:深灰|铁灰|枪灰|铅灰|dark\s*gr[ae]y)/i, '#555754'],
  [/(?:银色|银灰|浅灰|灰色|灰|silver|gr[ae]y)/i, '#a9aaa7'],
  [/(?:米色|沙色|卡其|燕麦|杏色|beige|sand|khaki|oat)/i, '#d2c0a2'],
  [/(?:棕色|褐色|咖色|咖啡|木色|原木|胡桃|brown|coffee|walnut|wood)/i, '#8b6248'],
  [/(?:酒红|砖红|赤褐|burgundy|maroon)/i, '#7f3638'],
  [/(?:红色|红|red|crimson)/i, '#c94c4c'],
  [/(?:橙色|橙|orange|tangerine)/i, '#dd8543'],
  [/(?:金色|金黄|gold|amber)/i, '#c69a45'],
  [/(?:黄色|黄|yellow)/i, '#d8bb4b'],
  [/(?:橄榄|军绿|olive)/i, '#777b4b'],
  [/(?:绿色|绿|green|emerald)/i, '#5f8c68'],
  [/(?:青色|青绿|薄荷|湖蓝|cyan|teal|mint|turquoise)/i, '#5c9996'],
  [/(?:藏蓝|海军蓝|靛蓝|navy|indigo)/i, '#384d68'],
  [/(?:蓝色|蓝|blue)/i, '#5b7fa3'],
  [/(?:紫色|紫|purple|violet|lavender)/i, '#806a97'],
  [/(?:粉色|粉|pink|blush)/i, '#d99aa3'],
  [/(?:白色|白|white)/i, '#f4f3ef'],
  [/(?:透明|半透明|transparent|clear)/i, '#d9dee2'],
];

export type AiImageColorSwatch = {
  label: string;
  color: string;
};

export const resolveAiImageColorSwatch = (value: unknown): AiImageColorSwatch | null => {
  const label = String(value || '').trim();
  if (!label) return null;

  const directColor = label.match(/#[0-9a-f]{8}\b|#[0-9a-f]{6}\b|#[0-9a-f]{4}\b|#[0-9a-f]{3}\b|(?:rgb|hsl)a?\([^)]*\)/i)?.[0];
  if (directColor) return { label, color: directColor };

  const matchedRule = AI_COLOR_SWATCH_RULES.find(([pattern]) => pattern.test(label));
  return { label, color: matchedRule?.[1] || '#a8a29e' };
};

export const getAiImageAnalysisPalette = (
  profile?: InspirationProfile | null,
  limit = 4,
): AiImageColorSwatch[] => {
  if (!profile || limit <= 0) return [];

  // Keep the card tolerant of older/newer AI response shapes. The normalized
  // profile uses cmf.colors, while some server responses expose the same
  // palette as colors, colorPalette, palette, or dominantColors.
  const profileRecord = profile as unknown as Record<string, unknown>;
  const cmfRecord = profileRecord.cmf && typeof profileRecord.cmf === 'object'
    ? profileRecord.cmf as Record<string, unknown>
    : {};
  const cmfColors = [
    ...toValueList(cmfRecord.colors),
    ...toValueList(profileRecord.colors),
    ...toValueList(profileRecord.colorPalette),
    ...toValueList(profileRecord.palette),
    ...toValueList(profileRecord.dominantColors),
  ];
  const aiColorTags = getReliableInspirationAiTags(profile)
    .filter(tag => tag.category === '色彩')
    .map(tag => tag.name);
  const uniqueSources = new Map<string, AiColorSource>();
  [...cmfColors, ...aiColorTags].forEach((value) => {
    const source = toAiColorSource(value);
    if (!source) return;
    const key = getInspirationColorFamilyKey(source.value);
    if (!key || key === 'transparent' || key === 'translucent') return;
    if (!uniqueSources.has(key)) uniqueSources.set(key, source);
  });

  return Array.from(uniqueSources.values())
    .map(source => {
      const swatch = resolveAiImageColorSwatch(source.value);
      return swatch ? { ...swatch, label: source.label } : null;
    })
    .filter((swatch): swatch is AiImageColorSwatch => !!swatch)
    .slice(0, limit);
};

export const getAiImageAnalysisTerms = (
  profile?: InspirationProfile | null,
  limit = 7,
): string[] => {
  if (!profile || limit <= 0) return [];

  const seen = new Set<string>();
  return getReliableInspirationAiTags(profile)
    .filter(tag => tag.category === '产品类别' || tag.category === '形态' || tag.category === '材质' || tag.category === '风格')
    .sort((left, right) => {
      const priority = { 产品类别: 0, 形态: 1, 材质: 2, 风格: 3 } as const;
      return priority[left.category as keyof typeof priority] - priority[right.category as keyof typeof priority]
        || right.confidence - left.confidence;
    })
    .map(tag => tag.name.trim())
    .filter((name) => {
      const key = name.toLocaleLowerCase().replace(/[\s\-_/·、，,。.（）()[\]【】]+/g, '');
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, limit);
};

const getAssetTypeLabel = (item: any) => {
  const sources = [item?.name, item?.path, item?.url, item?.content]
    .map(value => String(value || '').trim())
    .filter(Boolean);
  const extension = sources
    .map(source => source.match(/\.([a-z0-9]{2,5})(?:[?#].*)?$/i)?.[1])
    .find(Boolean);
  if (extension) return extension.toUpperCase();
  const dataImageType = sources
    .map(source => source.match(/^data:image\/([a-z0-9.+-]+);/i)?.[1])
    .find(Boolean);
  if (dataImageType) return dataImageType.replace('jpeg', 'jpg').toUpperCase();
  if (item?.type === 'image') return 'IMAGE';
  if (item?.type === 'video') return 'VIDEO';
  if (item?.type === 'text') return 'TEXT';
  return 'FILE';
};

type LazyCardImageProps = {
  src?: string;
  alt?: string;
  className?: string;
  style?: React.CSSProperties;
  title?: string;
  onClick?: React.MouseEventHandler<HTMLImageElement>;
  onLoad?: React.ReactEventHandler<HTMLImageElement>;
  onError?: React.ReactEventHandler<HTMLImageElement>;
  onVisible?: () => void;
};

type LazyCardVisibilityHandler = (visible: boolean) => void;
const lazyCardVisibilityHandlers = new Map<Element, LazyCardVisibilityHandler>();
let sharedLazyCardObserver: IntersectionObserver | null = null;

const getSharedLazyCardObserver = () => {
  if (typeof window === 'undefined' || !('IntersectionObserver' in window)) return null;
  if (!sharedLazyCardObserver) {
    sharedLazyCardObserver = new IntersectionObserver((entries) => {
      entries.forEach(entry => {
        lazyCardVisibilityHandlers.get(entry.target)?.(entry.isIntersecting || entry.intersectionRatio > 0);
      });
    }, { rootMargin: '520px 0px' });
  }
  return sharedLazyCardObserver;
};

function LazyCardImage({ src, alt = '', className, style, title, onClick, onLoad, onError, onVisible }: LazyCardImageProps) {
  const imgRef = useRef<HTMLImageElement | null>(null);
  const onVisibleRef = useRef(onVisible);
  const failedSrcRef = useRef('');
  const [visibleSrc, setVisibleSrc] = useState('');

  useEffect(() => {
    onVisibleRef.current = onVisible;
  }, [onVisible]);

  useEffect(() => {
    failedSrcRef.current = '';
    setVisibleSrc('');
    if (!src) return;
    let wasVisible = false;
    const setVisible = (visible: boolean) => {
      setVisibleSrc(current => {
        const next = visible && failedSrcRef.current !== src ? src : '';
        return current === next ? current : next;
      });
      if (visible && !wasVisible) onVisibleRef.current?.();
      wasVisible = visible;
    };

    const node = imgRef.current;
    const observer = getSharedLazyCardObserver();
    if (!node || !observer) {
      setVisible(true);
      return;
    }

    lazyCardVisibilityHandlers.set(node, setVisible);
    observer.observe(node);
    return () => {
      observer.unobserve(node);
      lazyCardVisibilityHandlers.delete(node);
    };
  }, [src]);

  return (
    <img
      ref={imgRef}
      src={visibleSrc || undefined}
      alt={alt}
      className={className}
      style={style}
      title={title}
      loading="lazy"
      decoding="async"
      draggable={false}
      onClick={onClick}
      onLoad={onLoad}
      onError={(event) => {
        failedSrcRef.current = src || '';
        setVisibleSrc('');
        onError?.(event);
      }}
    />
  );
}

function BufferItemCard({
  item, cardWidth, mediaHeight, isResizing,
  onResizeStart, onResizeEnd, onResize,
  onRemove, onRemoveFromFolder, onTogglePin,
  onImageClick, onVideoClick, isSelectMode,
  isSelected, onToggleSelect, onUpdateRemark, onUpdateText, showToast,
  onEnsureThumbnail, onCreateFloatingNote,
  onMediaDimensionsResolved,
  onTextEditStart, onTextEditEnd, preferFullImageSource = false,
  optimizeLargeList = false
}: any) {
  const [copied, setCopied] = useState(false);
  const [isMediaUnavailable, setIsMediaUnavailable] = useState(false);
  const [isExpanded, setIsExpanded] = useState(false);
  const isLongText = item.type === 'text' && item.content && item.content.length > 80;
  const [isEditingRemark, setIsEditingRemark] = useState(false);
  const [areRemarksExpanded, setAreRemarksExpanded] = useState(false);
  const [editingRemarkIndex, setEditingRemarkIndex] = useState<number | null>(null);
  const [editRemarkText, setEditRemarkText] = useState(item.remark || '');
  const [isEditingText, setIsEditingText] = useState(false);
  const [editContentText, setEditContentText] = useState(item.content || '');
  const [isHovered, setIsHovered] = useState(false);
  const [isAnalysisHoverReady, setIsAnalysisHoverReady] = useState(false);
  const analysisHoverRef = useRef<ReturnType<typeof createDelayedHover> | null>(null);
  const actionMenuRef = useRef<HTMLDivElement>(null);
  if (!analysisHoverRef.current) analysisHoverRef.current = createDelayedHover(setIsAnalysisHoverReady);
  useEffect(() => {
    analysisHoverRef.current?.leave();
    return () => analysisHoverRef.current?.cancel();
  }, [item.id, isSelectMode, isResizing]);
  const enterCard = () => {
    setIsHovered(true);
    if (!isSelectMode && !isResizing) analysisHoverRef.current?.enter();
  };
  const leaveCard = () => {
    setIsHovered(false);
    analysisHoverRef.current?.leave();
  };
  const [resolvedOriginalSize, setResolvedOriginalSize] = useState<{ width: number; height: number } | null>(null);
  const openUrlTimerRef = useRef<any | null>(null);
  const videoPreviewRef = useRef<HTMLVideoElement | null>(null);
  const resolutionLoadKeyRef = useRef('');
  const editStartContentRef = useRef(item.content || '');
  const editContentDirtyRef = useRef(false);
  const skipTextEditSaveRef = useRef(false);
  const finishingTextEditRef = useRef(false);
  const skipRemarkEditSaveRef = useRef(false);

  const isExternalHttpUrl = (value?: unknown) => (
    typeof value === 'string' &&
    /^https?:\/\//i.test(value.trim()) &&
    !value.includes('asset.localhost')
  );

  const isLocalPathLike = (value?: unknown) => (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    !isExternalHttpUrl(value) &&
    !value.trim().startsWith('data:') &&
    !value.includes('asset.localhost')
  );

  // 只把文本网址当作可打开链接；图片卡不再显示“打开原网址”。
  // 本地图片的 item.url 通常是 asset.localhost，不应被误判成网页来源。
  const webSourceUrl = [item.sourceUrl, item.pageUrl, item.originalUrl, item.type === 'text' ? item.path : '', item.type === 'text' ? item.url : '', item.content]
    .find((value) => isExternalHttpUrl(value)) || '';
  const isUrlText = item.type === 'text' && !!webSourceUrl && (item.isUrl || (item.content || '').trim() === webSourceUrl);
  const canShowInFolder = !!item.path && !isExternalHttpUrl(item.path) && !String(item.path).startsWith('data:');
  const remarkEntries: string[] = (() => {
    const fromList = Array.isArray(item.remarks)
      ? item.remarks.map((value: unknown) => String(value || '').trim()).filter(Boolean)
      : [];
    if (fromList.length > 0) return fromList;
    return typeof item.remark === 'string'
      ? item.remark.split(/\r?\n/).map((value: string) => value.trim()).filter(Boolean)
      : [];
  })();
  const shouldShowRemarkToggle = remarkEntries.length > 2 || remarkEntries.some(remark => remark.length > 48);
  const areRemarksClamped = shouldShowRemarkToggle && !areRemarksExpanded;
  const imageAnalysisTerms = getAiImageAnalysisTerms(item.inspirationProfile);
  const imageAnalysisPalette = getAiImageAnalysisPalette(item.inspirationProfile);

  const commitRemarkEdit = (options: { keepOpen?: boolean } = {}) => {
    skipRemarkEditSaveRef.current = false;
    const nextEntries = [...remarkEntries];
    const index = editingRemarkIndex ?? nextEntries.length;
    const nextText = editRemarkText.trim();

    if (nextText) {
      if (index >= 0 && index < nextEntries.length) nextEntries[index] = nextText;
      else nextEntries.push(nextText);
    } else if (index >= 0 && index < nextEntries.length) {
      nextEntries.splice(index, 1);
    }

    const cleanEntries = nextEntries.map((value) => value.trim()).filter(Boolean);
    onUpdateRemark(item.id, cleanEntries.join('\n'), cleanEntries);

    if (!options.keepOpen) {
      setIsEditingRemark(false);
      setEditingRemarkIndex(null);
      setEditRemarkText('');
    }

    return cleanEntries;
  };

  const beginNewRemark = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const latestEntries = isEditingRemark ? commitRemarkEdit({ keepOpen: true }) : remarkEntries;
    setEditingRemarkIndex(latestEntries.length);
    setEditRemarkText('');
    setIsEditingRemark(true);
    setAreRemarksExpanded(true);
  };

  const beginEditRemark = (index: number, e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (openUrlTimerRef.current) {
      window.clearTimeout(openUrlTimerRef.current);
      openUrlTimerRef.current = null;
    }
    const latestEntries = isEditingRemark ? commitRemarkEdit({ keepOpen: true }) : remarkEntries;
    const nextIndex = Math.max(0, Math.min(index, Math.max(0, latestEntries.length - 1)));
    setEditingRemarkIndex(nextIndex);
    setEditRemarkText(latestEntries[nextIndex] || '');
    setIsEditingRemark(true);
    setAreRemarksExpanded(true);
  };

  const cancelRemarkEdit = () => {
    skipRemarkEditSaveRef.current = true;
    setIsEditingRemark(false);
    setEditingRemarkIndex(null);
    setEditRemarkText('');
  };

  useEffect(() => {
    setIsEditingRemark(false);
    setAreRemarksExpanded(false);
    setEditingRemarkIndex(null);
    setEditRemarkText('');
  }, [item?.id]);

  useEffect(() => {
    const nextContent = item.content || '';
    editStartContentRef.current = nextContent;
    editContentDirtyRef.current = false;
    setEditContentText(nextContent);
    setIsEditingText(false);
  }, [item?.id]);

  useEffect(() => {
    if (isEditingText) return;
    const nextContent = item.content || '';
    editStartContentRef.current = nextContent;
    editContentDirtyRef.current = false;
    setEditContentText(nextContent);
  }, [item?.content, isEditingText]);

  useEffect(() => () => {
    if (openUrlTimerRef.current) window.clearTimeout(openUrlTimerRef.current);
  }, []);

  const handleOpenFile = (e: React.MouseEvent | any) => {
    e.preventDefault(); e.stopPropagation();
    if (item.path) {
        invoke('open_file', { path: item.path }).catch(()=>{});
    }
  };

  const handleShowInFolder = async (e: React.MouseEvent | any) => {
    e.preventDefault(); e.stopPropagation();
    if (!item.path) return;

    const cachePath = String(item.path || '');
    const originalPath = [item.sourceUrl, item.originalUrl, item.sourcePath, item.originalPath]
      .find((value) => isLocalPathLike(value) && String(value) !== cachePath) as string | undefined;

    let targetPath = cachePath;
    let usedOriginal = false;

    if (originalPath) {
      try {
        const kind = await invoke<'file' | 'directory' | 'missing'>('path_kind', { path: originalPath });
        if (kind === 'file' || kind === 'directory') {
          targetPath = originalPath;
          usedOriginal = true;
        }
      } catch (err) {
        console.warn('检查原文件路径失败，改用缓存路径:', err);
      }
    }

    invoke('show_in_folder', { path: targetPath }).then(() => {
      if (!usedOriginal && originalPath) showToast?.('原文件已不存在，已定位缓存副本');
    }).catch((err) => {
      console.warn('在文件夹中显示失败:', err);
      showToast?.('无法定位原文件或缓存文件');
    });
  };

  const handleOpenSourceUrl = (e: React.MouseEvent | any) => {
    e.preventDefault();
    e.stopPropagation();
    if (!webSourceUrl) return;
    if (e.detail && e.detail > 1) return;
    if (openUrlTimerRef.current) window.clearTimeout(openUrlTimerRef.current);
    openUrlTimerRef.current = window.setTimeout(() => {
      openUrlTimerRef.current = null;
      invoke('open_file', { path: webSourceUrl }).catch(() => {
        showToast?.('无法打开网址');
      });
    }, 220);
  };

  const handleOpenRemarkUrl = (url: string, e: React.MouseEvent | any) => {
    e.preventDefault();
    e.stopPropagation();
    if (!isExternalHttpUrl(url)) return;
    if (e.detail && e.detail > 1) return;
    if (openUrlTimerRef.current) window.clearTimeout(openUrlTimerRef.current);
    openUrlTimerRef.current = window.setTimeout(() => {
      openUrlTimerRef.current = null;
      invoke('open_file', { path: url.trim() }).catch(() => {
        showToast?.('无法打开网址');
      });
    }, 220);
  };

  const handleSaveFile = async (e: React.MouseEvent | any) => {
    e.preventDefault(); e.stopPropagation();
    try {
      if (item.type === 'image') {
        if (await saveOriginalImageAs(item, { onFetching: () => showToast('正在获取原图…') })) showToast('保存成功');
        return;
      }
      const isText = item.type === 'text';
      const defaultName = isText
          ? `${item.name || '文本片段'}_${Date.now()}.txt`
          : (item.name || `文件_${Date.now()}`);

      const savePath = await save({
        defaultPath: defaultName,
        filters: isText
            ? [{ name: 'Text', extensions: ['txt'] }]
            : [{ name: 'All Files', extensions: ['*'] }]
      });

      if (!savePath) return;

      await invoke('save_item_source_as', {
        source: item.path || item.url || '',
        dest: savePath,
        content: item.content || '',
        itemType: item.type,
      });
      showToast('💾 保存成功');
    } catch (err) {
      showToast(manualSaveError(err));
    }
  };

  const markCopied = (msg: string) => {
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
    showToast(msg);
  };

  const handleCopy = async (e: React.MouseEvent | any) => {
    e.preventDefault();
    e.stopPropagation();

    try {
      if (item.type === 'text') {
        await navigator.clipboard.writeText(item.content || '');
        markCopied('📋 文本已复制');
        return;
      }

      if (item.type === 'image') {
        const source = item.path || item.url || item.content || '';
        if (!source) throw new Error('没有可复制的图片');

        if (await writeLocalImageFileToClipboard(source)) {
          markCopied('📋 图片已复制');
          return;
        }

        try {
          await invoke('copy_image', { dataUrl: source });
        } catch (err) {
          console.warn('native card image copy failed:', err);
          const pngDataUrl = await imageSourceToPngDataUrl(source);
          try {
            await invoke('copy_image', { dataUrl: pngDataUrl });
          } catch (pngError) {
            console.warn('native card PNG copy failed:', pngError);
            await writeImageSourceToClipboard(pngDataUrl);
          }
        }
        markCopied('📋 图片已复制');
        return;
      }

      await navigator.clipboard.writeText(item.path || item.name || '');
      markCopied('📋 路径已复制');
    } catch (err) {
      console.error('复制失败:', err);
      showToast(item.type === 'image' ? '❌ 图片复制失败' : '❌ 复制失败');
    }
  };


  useEffect(() => {
    if (!isHovered) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (shouldPreserveNativeTextCopy(e)) return;
      if (e.repeat) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c') {
        e.preventDefault();
        e.stopPropagation();
        handleCopy(e);
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    document.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
      document.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [isHovered, item]);

  const startResizingCard = (e: React.MouseEvent) => {
    e.preventDefault(); e.stopPropagation();
    onResizeStart();
    const startX = e.clientX;
    const startY = e.clientY;
    const startW = e.currentTarget.parentElement?.offsetWidth || 320;
    const startH = mediaHeight;

    const onMouseMove = (me: MouseEvent) => {
      const deltaX = me.clientX - startX;
      const deltaY = me.clientY - startY;
      const newW = Math.max(100, Math.min(800, startW + deltaX));
      const newH = Math.max(40, Math.min(600, startH + deltaY));
      onResize(newW, newH);
    };

    const onMouseUp = () => {
      onResizeEnd();
      document.removeEventListener('mousemove', onMouseMove);
      document.removeEventListener('mouseup', onMouseUp);
    };

    document.addEventListener('mousemove', onMouseMove);
    document.addEventListener('mouseup', onMouseUp);
  };

  const isSmallCard = cardWidth < 200;
  const visualScale = Math.max(0.56, Math.min(1.16, (Number(cardWidth) || 320) / 320));
  const scaleSize = (value: number, min = 1) => Math.max(min, Math.round(value * visualScale));
  const cardRadius = 'var(--ui-radius-card)';
  const chipRadius = 'var(--ui-radius-small)';
  const paletteDotSize = scaleSize(18, 10);
  const paletteGap = scaleSize(6, 4);
  const btnClass = `${isSmallCard ? 'p-1 rounded-[var(--ui-radius-control)]' : 'p-1.5 rounded-[var(--ui-radius-control)]'} border border-white/55 bg-white/88 dark:border-stone-600/70 dark:bg-stone-800/90 backdrop-blur-xl text-stone-500 dark:text-stone-300 hover:text-stone-950 hover:bg-white dark:hover:bg-stone-700 dark:hover:text-white shadow-[0_2px_8px_rgba(0,0,0,0.08)] transition-all pointer-events-auto`;
  const iconClass = isSmallCard ? 'w-3 h-3' : 'w-3.5 h-3.5';
  const hasCompactAiTerms = item.type === 'image'
    && (imageAnalysisTerms.length > 0 || imageAnalysisPalette.length > 0);
  const imageCardSource = getImageListSource(item, { allowOriginalFallback: !!preferFullImageSource });
  const imagePreviewSource = getPreviewOriginalSource(item);
  const imagePreviewPlaceholderSource = getPreviewPlaceholderSource(item);
  const imageDisplayName = item.name || item.content || 'image';
  const videoThumbnail = item.thumbnail || item.cover || (typeof item.url === 'string' && item.url.startsWith('data:image/') ? item.url : '');
  const rawVideoPreviewSource = item.url || (item.path ? convertFileSrc(item.path) : '');
  const videoPreviewSource = typeof rawVideoPreviewSource === 'string' && rawVideoPreviewSource.startsWith('data:image/') ? '' : rawVideoPreviewSource;
  const videoDisplayName = item.name || item.content || 'video';
  const isInlineMediaCard = item.type === 'image' || item.type === 'video';
  const assetTypeLabel = getAssetTypeLabel(item);
  const declaredOriginalSize = normalizeMediaDimensions(item);
  const assetOriginalSize = getItemMediaDimensions(item, resolvedOriginalSize);
  const mediaAspectRatio = getMediaAspectRatio(item, resolvedOriginalSize);
  const canPreviewVideoInline = item.type === 'video' && !!videoPreviewSource && isHovered && !isSelectMode;
  const resolvedMediaHeight = mediaAspectRatio
    ? Math.max(1, Number(cardWidth) || 1) / mediaAspectRatio
    : Math.max(1, Number(mediaHeight) || 1);
  const cardStyle: React.CSSProperties = optimizeLargeList ? {
    contentVisibility: 'auto',
    containIntrinsicSize: `${Math.max(120, resolvedMediaHeight + 48)}px`,
    borderRadius: cardRadius,
  } : { borderRadius: cardRadius };
  const cardEdgeRadius = 'calc(var(--ui-radius-card) - var(--ui-stroke))';
  const roundedTopStyle = { borderTopLeftRadius: cardEdgeRadius, borderTopRightRadius: cardEdgeRadius };
  const roundedBottomStyle = { borderBottomLeftRadius: cardEdgeRadius, borderBottomRightRadius: cardEdgeRadius };
  const mediaFrameStyle: React.CSSProperties = mediaAspectRatio
    ? { aspectRatio: `${assetOriginalSize!.width} / ${assetOriginalSize!.height}`, ...roundedTopStyle }
    : { height: mediaHeight, ...roundedTopStyle };
  const showCollapsibleDetails = !isInlineMediaCard || isHovered || isEditingRemark;

  useEffect(() => {
    resolutionLoadKeyRef.current = '';
    setResolvedOriginalSize(null);
    setIsMediaUnavailable(item.sourceAvailability === 'missing' || item.sourceAvailability === 'unavailable');
  }, [imageCardSource, item.id, item.sourceAvailability]);

  const recordResolvedMediaSize = (width: unknown, height: unknown) => {
    if (declaredOriginalSize) return;
    const next = normalizeMediaDimensions({ width: Number(width), height: Number(height) });
    if (!next) return;
    setResolvedOriginalSize(current => (
      current?.width === next.width && current?.height === next.height ? current : next
    ));
    onMediaDimensionsResolved?.(item.id, next);
  };

  const resolveOriginalImageSize = () => {
    if (item.type !== 'image' || declaredOriginalSize) return;
    const originalSource = String(
      (item.path ? convertFileSrc(item.path) : '')
      || item.url
      || item.content
      || '',
    ).trim();
    if (!originalSource || originalSource === String(item.thumbnail || '').trim()) return;
    const loadKey = `${item.id}|${originalSource}`;
    if (resolutionLoadKeyRef.current === loadKey) return;
    resolutionLoadKeyRef.current = loadKey;

    const image = new window.Image();
    image.decoding = 'async';
    image.onload = () => {
      const width = Math.round(image.naturalWidth || image.width || 0);
      const height = Math.round(image.naturalHeight || image.height || 0);
      recordResolvedMediaSize(width, height);
      image.onload = null;
      image.onerror = null;
    };
    image.onerror = () => {
      image.onload = null;
      image.onerror = null;
    };
    image.src = originalSource;
  };

  useEffect(() => {
    const video = videoPreviewRef.current;
    if (!canPreviewVideoInline || !video) return;
    video.muted = true;
    const playPromise = video.play();
    if (playPromise && typeof playPromise.catch === 'function') playPromise.catch(() => {});
  }, [canPreviewVideoInline, videoPreviewSource, item?.id]);

  useEffect(() => {
    if (item.type !== 'image' || item.thumbnail || imageCardSource) return;
    const timer = window.setTimeout(() => onEnsureThumbnail?.(item), optimizeLargeList ? 120 : 0);
    return () => window.clearTimeout(timer);
  }, [imageCardSource, item?.id, item?.thumbnail, item?.type, optimizeLargeList, onEnsureThumbnail]);

  const saveTextContent = () => {
    if (skipTextEditSaveRef.current) {
      skipTextEditSaveRef.current = false;
      return;
    }
    if (finishingTextEditRef.current) return;

    finishingTextEditRef.current = true;
    window.setTimeout(() => {
      finishingTextEditRef.current = false;
    }, 0);

    const originalText = editStartContentRef.current;
    const nextText = editContentText.trim();
    if (!nextText) {
      showToast?.('文本不能为空');
      setEditContentText(originalText);
      setIsEditingText(false);
      return;
    }

    setIsEditingText(false);
    setEditContentText(nextText);
    editStartContentRef.current = nextText;
    const shouldCommit = editContentDirtyRef.current && (
      nextText !== originalText.trim() ||
      nextText !== (item.content || '')
    );
    editContentDirtyRef.current = false;

    if (shouldCommit && typeof onUpdateText === 'function') {
      onUpdateText(item.id, nextText);
      showToast?.('文本已更新');
    }
    if (typeof onTextEditEnd === 'function') onTextEditEnd(item.id);
  };

  const cancelTextEdit = () => {
    const originalText = editStartContentRef.current;
    skipTextEditSaveRef.current = true;
    editContentDirtyRef.current = false;
    setEditContentText(originalText);
    setIsEditingText(false);
    if (typeof onTextEditEnd === 'function') onTextEditEnd(item.id);
  };

  const startTextEditFromCard = (e: React.MouseEvent | any) => {
    if (item.type !== 'text' || isSelectMode) return;
    e.preventDefault();
    e.stopPropagation();
    if (openUrlTimerRef.current) {
      window.clearTimeout(openUrlTimerRef.current);
      openUrlTimerRef.current = null;
    }
    skipTextEditSaveRef.current = false;
    setIsEditingRemark(false);
    setIsExpanded(true);
    editStartContentRef.current = item.content || '';
    editContentDirtyRef.current = false;
    setEditContentText(editStartContentRef.current);
    if (typeof onTextEditStart === 'function') onTextEditStart(item.id);
    setIsEditingText(true);
  };

return (
    <motion.div
      data-asset-card="true"
      data-asset-selected={Boolean(isSelectMode && isSelected)}
      layout={!optimizeLargeList}
      transition={optimizeLargeList ? { duration: 0.12 } : { layout: { type: 'tween', duration: isResizing ? 0 : 0.24, ease: [0.16, 1, 0.3, 1] }, default: { type: 'tween', duration: 0.2, ease: [0.16, 1, 0.3, 1] } }}
      initial={optimizeLargeList ? false : { opacity: 0, scale: 0.98 }} animate={{ opacity: 1, scale: 1 }} exit={optimizeLargeList ? undefined : { opacity: 0, scale: 0.98 }}
      onMouseEnter={enterCard} onMouseLeave={leaveCard}
      onPointerEnter={enterCard} onPointerLeave={leaveCard}
      draggable={false}
      onDragStart={(e: any) => e.preventDefault()}
      className={`group relative transition-[border-color,box-shadow] duration-200 flex flex-col overflow-hidden bg-white dark:bg-stone-900 ${optimizeLargeList ? '' : 'will-change-transform'} ${isSelectMode && isSelected ? 'ring-2 ring-blue-500 border-blue-500' : 'border border-stone-200/90 dark:border-stone-700 hover:border-stone-300 hover:shadow-[0_8px_20px_rgba(24,24,27,0.07)] dark:hover:border-stone-600 hover:z-50'}`}
      style={cardStyle}
    >
      {!isSelectMode && (
        <div className="absolute bottom-0 right-0 w-7 h-7 cursor-nwse-resize z-[40] flex items-end justify-end p-2 opacity-0 group-hover:opacity-100 transition-opacity rounded-br-[var(--ui-radius-dialog)]" style={{ borderBottomRightRadius: cardRadius }} onMouseDown={startResizingCard} title="拖动调整所有卡片尺寸">
          <svg viewBox="0 0 6 6" className="w-2.5 h-2.5 text-stone-400/80 dark:text-stone-500/80"><path d="M6 0 L6 6 L0 6 Z" fill="currentColor"/></svg>
        </div>
      )}

      {isSelectMode && <div data-asset-selection-overlay="true" className="absolute inset-0 z-50 bg-black/[0.03] dark:bg-black/20 cursor-pointer flex items-start justify-end p-2.5" style={{ borderRadius: cardRadius }} onClick={(e) => { e.preventDefault(); e.stopPropagation(); onToggleSelect(e); }}><div className={`w-4 h-4 rounded-[var(--ui-radius-small)] shadow-sm border flex items-center justify-center transition-colors ${isSelected ? 'bg-blue-600 border-blue-600' : 'border-stone-300 dark:border-stone-500 bg-white/90 dark:bg-stone-800/90'}`}>{isSelected && <Check className="w-3 h-3 text-white" strokeWidth={3} />}</div></div>}

      {!isSelectMode && <>
        <button type="button" data-no-drag="true" className="drawer-asset-more" title="素材操作" aria-label={`素材操作 ${item.name || ''}`}
          onPointerDown={event => event.stopPropagation()}
          onClick={event => {
            event.stopPropagation();
            const menu = actionMenuRef.current;
            if (!menu) return;
            const { right, bottom } = event.currentTarget.getBoundingClientRect();
            menu.style.left = `${Math.max(5, right - 155)}px`;
            menu.style.top = `${Math.min(bottom + 4, window.innerHeight - 245)}px`;
            menu.togglePopover();
          }}><Ellipsis size={16} /></button>
        <div ref={actionMenuRef} popover="auto" className="drawer-asset-menu" data-no-drag="true"
          onPointerDown={event => event.stopPropagation()} onMouseDown={event => event.stopPropagation()}
          onClickCapture={event => {
            if ((event.target as Element).closest('button')) actionMenuRef.current?.hidePopover();
          }}>
          <button
            onMouseDown={beginNewRemark}
            onClick={e => { e.preventDefault(); e.stopPropagation(); }} title="新增标签备注" className={btnClass}
          ><Tag className={iconClass} />添加备注</button>

          <button onClick={(e) => { e.preventDefault(); e.stopPropagation(); onTogglePin(); }} title={item.isQuickAccess ? "取消快速访问" : "固定到快速访问"} className={`${btnClass} ${item.isQuickAccess ? 'text-amber-500' : ''}`}><Star className={`${iconClass} ${item.isQuickAccess ? 'fill-amber-400 text-amber-500' : ''}`} />{item.isQuickAccess ? '取消快速访问' : '固定到快速访问'}</button>

          {typeof onCreateFloatingNote === 'function' && (
            <button
              type="button"
              onPointerDown={(e) => { e.preventDefault(); e.stopPropagation(); }}
              onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); }}
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                onCreateFloatingNote(item, item.type === 'image' ? { topmost: true } : undefined);
              }}
              title="固定为桌面便签"
              className={`${btnClass} hover:text-amber-600`}
            ><StickyNote className={iconClass} />固定为便签</button>
          )}

          {item.folderId && (
            <button
              onClick={(e) => { e.preventDefault(); e.stopPropagation(); onRemoveFromFolder(); }}
              title="移出当前文件夹"
              className={`${btnClass} hover:text-amber-500`}
            ><FolderMinus className={iconClass} />移出文件夹</button>
          )}

          {canShowInFolder && <button onClick={handleShowInFolder} title="在文件夹中显示（原文件优先，丢失则定位缓存）" className={`${btnClass} hover:text-blue-600`}><FolderOpen className={iconClass} />在文件夹中显示</button>}
          <button onClick={handleSaveFile} title="另存为文件" className={`${btnClass} hover:text-blue-500`}><Download className={iconClass} />另存为</button>
          <button type="button" data-no-drag="true" onPointerDown={(e) => { e.preventDefault(); e.stopPropagation(); }} onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); }} onClick={handleCopy} title="复制 (Ctrl+C)" className={`${btnClass} hover:text-emerald-600`}>{copied ? <Check className={`${iconClass} text-emerald-500`} /> : <Copy className={iconClass} />}复制</button>
          <button
            onClick={(e) => { e.preventDefault(); e.stopPropagation(); onRemove(); }}
            title={item.isQuickAccess ? "该项目已锁定保护" : "删除"}
            className={`${btnClass} ${item.isQuickAccess ? 'text-amber-500 dark:text-amber-400 cursor-default opacity-80 hover:text-amber-500' : 'hover:text-red-600'}`}
          >{item.isQuickAccess ? <ShieldCheck className={iconClass} /> : <X className={iconClass} />}{item.isQuickAccess ? '已锁定保护' : '删除'}</button>
        </div>
      </>}

      {item.type === 'image' && (
        <div data-asset-media="true" className="relative w-full overflow-hidden" style={mediaFrameStyle}>
          <LazyCardImage
            src={imageCardSource}
            alt={imageDisplayName}
            className="h-full w-full object-cover cursor-pointer bg-stone-100 transition-transform duration-300 group-hover:scale-[1.015] dark:bg-stone-950"
            style={roundedTopStyle}
            title="点击预览"
            onVisible={() => {
              onEnsureThumbnail?.(item);
              resolveOriginalImageSize();
            }}
            onLoad={(event) => recordResolvedMediaSize(
              event.currentTarget.naturalWidth || event.currentTarget.width,
              event.currentTarget.naturalHeight || event.currentTarget.height,
            )}
            onError={() => setIsMediaUnavailable(true)}
            onClick={(e) => { e.preventDefault(); e.stopPropagation(); !isSelectMode && onImageClick?.(imagePreviewSource, item, imagePreviewPlaceholderSource); }}
          />
          {isMediaUnavailable && (
            <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-stone-100/95 px-4 text-center text-[11px] font-medium text-stone-500 dark:bg-stone-900/95 dark:text-stone-400">
              原文件暂不可用
            </div>
          )}
        </div>
      )}

      {item.type === 'video' && (
        <div
          data-asset-media="true"
          className="relative w-full group/video cursor-pointer bg-stone-900 rounded-t-[var(--ui-radius-dialog)] overflow-hidden"
          style={mediaFrameStyle}
          onClick={(e) => { e.preventDefault(); e.stopPropagation(); !isSelectMode && onVideoClick?.(item); }}
          title="悬停预览，点击在抽屉内播放"
        >
          {canPreviewVideoInline ? (
            <video
              ref={videoPreviewRef}
              src={videoPreviewSource}
              className="h-full w-full object-cover"
              muted
              loop
              playsInline
              autoPlay
              preload="metadata"
              controls={false}
              draggable={false}
              onLoadedMetadata={(event) => recordResolvedMediaSize(
                event.currentTarget.videoWidth,
                event.currentTarget.videoHeight,
              )}
            />
          ) : videoThumbnail ? (
            <LazyCardImage
              src={videoThumbnail}
              alt={videoDisplayName}
              className="w-full h-full object-cover opacity-80 group-hover/video:opacity-100 transition-opacity"
              onLoad={(event) => recordResolvedMediaSize(
                event.currentTarget.naturalWidth || event.currentTarget.width,
                event.currentTarget.naturalHeight || event.currentTarget.height,
              )}
            />
          ) : <div className="w-full h-full bg-gradient-to-br from-stone-800 to-stone-900 flex items-center justify-center"><Film className="w-12 h-12 text-stone-700/60" /></div>}
          {!canPreviewVideoInline && (
            <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/10 transition-colors group-hover/video:bg-black/20">
              <div className="flex h-10 w-10 items-center justify-center rounded-[var(--ui-radius-panel)] border border-white/20 bg-white/20 text-white shadow-lg backdrop-blur-md transition-transform group-hover/video:scale-105">
                <Play className="ml-0.5 h-4 w-4 fill-white opacity-90" />
              </div>
            </div>
          )}
        </div>
      )}

      {isInlineMediaCard && (
        <div data-asset-metadata="true" className="flex min-h-9 shrink-0 flex-col justify-center border-t border-stone-200/80 bg-white px-2.5 text-[11px] text-stone-500 dark:border-stone-700 dark:bg-stone-900 dark:text-stone-400">
          <span data-asset-title="true" className="truncate" title={item.type === 'image' ? imageDisplayName : videoDisplayName}>
            {item.type === 'image' ? imageDisplayName : videoDisplayName}
          </span>
          <span className="truncate tabular-nums">
            {assetTypeLabel}{assetOriginalSize ? ` · ${assetOriginalSize.width} × ${assetOriginalSize.height}` : ''}
          </span>
        </div>
      )}

      {!isInlineMediaCard && (
        <div className="p-3.5 flex flex-col justify-start">
          {(item.type === 'file' || item.type === 'video') ? (
            <div className="flex items-center gap-2 cursor-pointer hover:opacity-70 transition-opacity mt-auto mb-auto" onClick={(e) => { e.preventDefault(); e.stopPropagation(); !isSelectMode && handleOpenFile(e); }} title="使用系统默认软件打开">
              {item.type === 'video' ? <Film className="w-4 h-4 text-emerald-500 dark:text-emerald-400 shrink-0" /> : <FileIcon className="w-4 h-4 text-stone-400 dark:text-stone-500 shrink-0" />}
              <span className="text-xs font-medium text-stone-600 dark:text-stone-300 truncate">{item.name}</span>
            </div>
          ) : (
            <div
              className={`relative flex flex-col ${isExpanded ? 'max-h-[500px] overflow-y-auto pr-1 [&::-webkit-scrollbar]:w-1 [&::-webkit-scrollbar-track]:bg-transparent [&::-webkit-scrollbar-thumb]:bg-stone-300 dark:[&::-webkit-scrollbar-thumb]:bg-stone-600 [&::-webkit-scrollbar-thumb]:rounded-full' : 'max-h-[150px] overflow-hidden'}`}
              onDoubleClick={startTextEditFromCard}
              title={item.type === 'text' && !isEditingText ? '双击编辑文本' : undefined}
            >
            {isEditingText ? (
              <div
                data-no-drag="true"
                onPointerDown={(e) => e.stopPropagation()}
                onMouseDown={(e) => e.stopPropagation()}
                onClick={(e) => e.stopPropagation()}
                className="space-y-2"
              >
                <textarea
                  autoFocus
                  value={editContentText}
                  onChange={(e) => {
                    const nextValue = e.target.value;
                    editContentDirtyRef.current = nextValue !== editStartContentRef.current;
                    setEditContentText(nextValue);
                  }}
                  onBlur={saveTextContent}
                  onKeyDown={(e) => {
                    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                      e.preventDefault();
                      saveTextContent();
                    }
                    if (e.key === 'Escape') {
                      e.preventDefault();
                      cancelTextEdit();
                    }
                  }}
                  placeholder="编辑文本内容..."
                  className="min-h-[96px] w-full resize-y rounded-[var(--ui-radius-panel)] border border-stone-200 bg-stone-50/80 p-2.5 text-xs leading-5 text-stone-700 outline-none transition-colors placeholder:text-stone-500 focus:border-blue-300 focus:bg-white focus:ring-2 focus:ring-blue-500/10 dark:border-stone-700 dark:bg-stone-900/45 dark:text-stone-200 dark:placeholder:text-stone-400 dark:focus:border-blue-500/55 dark:focus:bg-stone-900"
                />
                <div className="text-[10px] text-stone-400 dark:text-stone-500">Ctrl + Enter 保存，Esc 取消；失焦自动保存</div>
              </div>
            ) : isUrlText ? (
              <button
                onClick={handleOpenSourceUrl}
                onDoubleClick={startTextEditFromCard}
                title="单击打开网址，双击编辑文本"
                className="group/link flex items-center gap-2 text-left rounded-[var(--ui-radius-panel)] bg-sky-50/80 dark:bg-sky-900/20 border border-sky-100 dark:border-sky-800/40 px-3 py-2 hover:bg-sky-100 dark:hover:bg-sky-900/35 transition-colors"
              >
                <Link className="w-4 h-4 text-sky-500 dark:text-sky-400 shrink-0" />
                <span className="text-xs font-medium text-sky-700 dark:text-sky-300 leading-relaxed truncate underline-offset-2 group-hover/link:underline">{webSourceUrl}</span>
              </button>
            ) : (
              <p className={`text-xs text-stone-600 dark:text-stone-300 leading-relaxed ${isExpanded ? 'whitespace-pre-wrap' : 'line-clamp-5'}`}>{item.content}</p>
            )}
            {!isEditingText && !isUrlText && isLongText && <button onClick={(e) => { e.preventDefault(); e.stopPropagation(); setIsExpanded(!isExpanded); }} className="relative z-10 mt-1.5 inline-flex w-fit shrink-0 self-start rounded-[var(--ui-radius-control)] px-2 py-1 text-left text-[11px] font-semibold text-black transition-colors hover:bg-stone-100 hover:text-black dark:text-white dark:hover:bg-white/10 dark:hover:text-white">{isExpanded ? '收起全文' : '展开阅读全文...'}</button>}
            </div>
          )}
        </div>
      )}

      <AnimatePresence initial={false}>
        {hasCompactAiTerms && isHovered && isAnalysisHoverReady && !isSelectMode && !isResizing && (
          <motion.div
            key="compact-ai-terms"
            data-asset-analysis="true"
            data-no-drag="true"
            onPointerDown={(e) => e.stopPropagation()}
            onMouseDown={(e) => e.stopPropagation()}
            className="overflow-hidden px-3.5 pb-3 pt-2"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ type: 'tween', duration: 0.14, ease: 'easeOut' }}
          >
            <div className="rounded-[var(--ui-radius-control)] border border-stone-200/70 dark:border-stone-700/60 bg-stone-50/75 dark:bg-stone-900/28 px-2.5 py-2 shadow-sm">
              {imageAnalysisPalette.length > 0 && (
                <div className="flex items-center" style={{ gap: paletteGap }}>
                  {imageAnalysisPalette.map((swatch) => (
                    <motion.span
                      key={swatch.label}
                      data-ai-color-swatch={swatch.label}
                      className="rounded-full border border-black/10 dark:border-white/15 shadow-inner"
                      style={{ backgroundColor: swatch.color, height: paletteDotSize, width: paletteDotSize }}
                      title={swatch.label}
                      initial={{ opacity: 0 }}
                      animate={{ opacity: 1 }}
                      transition={{ type: 'tween', duration: 0.12, ease: 'easeOut' }}
                    />
                  ))}
                </div>
              )}
              <motion.div
                className={`${imageAnalysisPalette.length > 0 ? 'mt-2 ' : ''}flex flex-wrap gap-1 overflow-hidden`}
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                transition={{ duration: 0.12, ease: 'easeOut' }}
              >
                {imageAnalysisTerms.map((term: string) => (
                  <span key={term} className="rounded-full bg-white/75 dark:bg-stone-800/75 border border-stone-200/70 dark:border-stone-700/60 px-1.5 py-0.5 text-[9px] font-bold text-stone-500 dark:text-stone-300" style={{ borderRadius: chipRadius }}>{term}</span>
                ))}
              </motion.div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      <AnimatePresence initial={false}>
        {isEditingRemark && (
          <motion.div
            key={`remark-editor-${editingRemarkIndex ?? 'new'}`}
            initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ type: 'tween', duration: 0.14, ease: 'easeOut' }}
            className="overflow-hidden rounded-b-[var(--ui-radius-dialog)] will-change-transform mt-auto shrink-0" style={roundedBottomStyle} onClick={e => { e.preventDefault(); e.stopPropagation(); }}
          >
            <div className="px-3 pb-3 pt-1">
              <textarea
                autoFocus value={editRemarkText} onChange={e => setEditRemarkText(e.target.value)}
                onPaste={e => e.stopPropagation()}
                onBlur={() => {
                  if (skipRemarkEditSaveRef.current) {
                    skipRemarkEditSaveRef.current = false;
                    return;
                  }
                  commitRemarkEdit();
                }}
                onKeyDown={e => {
                  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); commitRemarkEdit(); }
                  if (e.key === 'Escape') { e.preventDefault(); cancelRemarkEdit(); }
                }}
                placeholder="新增标签备注..."
                rows={3}
                className="min-h-[72px] max-h-40 w-full resize-y whitespace-pre-wrap break-words rounded-[var(--ui-radius-panel)] border border-stone-200 bg-stone-50/85 p-2 text-xs leading-5 text-stone-800 outline-none transition-colors placeholder:text-stone-500 focus:border-blue-300 focus:bg-white focus:ring-2 focus:ring-blue-500/10 dark:border-stone-700 dark:bg-stone-900/60 dark:text-stone-100 dark:placeholder:text-stone-400 dark:focus:border-blue-500/55 dark:focus:bg-stone-900"
                style={{ borderRadius: chipRadius }}
              />
            </div>
          </motion.div>
        )}

        {remarkEntries.length > 0 && showCollapsibleDetails && (
          <motion.div
            key="remark-display"
            initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ type: 'tween', duration: 0.14, ease: 'easeOut' }}
            className="overflow-hidden rounded-b-[var(--ui-radius-dialog)] will-change-transform mt-auto shrink-0"
            style={roundedBottomStyle}
          >
            <div className="px-3 pb-3 pt-1">
              <div className="relative">
                {shouldShowRemarkToggle && (
                  <button
                    type="button"
                    className="absolute right-0 top-0 z-10 flex h-6 w-6 items-center justify-center rounded-[var(--ui-radius-control)] border border-stone-200 bg-white text-stone-500 shadow-none transition-colors hover:border-blue-200 hover:bg-blue-50 hover:text-blue-600 dark:border-stone-700 dark:bg-stone-900 dark:text-stone-400 dark:hover:border-blue-500/35 dark:hover:bg-blue-400/10 dark:hover:text-blue-300"
                    onClick={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      setAreRemarksExpanded(value => !value);
                    }}
                    title={areRemarksExpanded ? '收起标签' : '展开全部标签'}
                  >
                    <span
                      className={`block h-0 w-0 border-x-[4px] border-t-[5px] border-x-transparent border-t-current transition-transform ${areRemarksExpanded ? 'rotate-180' : ''}`}
                    />
                  </button>
                )}
                <div
                  className={`flex flex-wrap items-start gap-1.5 ${shouldShowRemarkToggle ? 'pr-8' : ''}`}
                  style={areRemarksClamped ? { maxHeight: 58, overflow: 'hidden' } : undefined}
                >
                {remarkEntries.map((remark, index) => {
                  const isUrlRemark = isExternalHttpUrl(remark);
                  return (
                    <button
                      key={`${index}-${remark.slice(0, 24)}`}
                      type="button"
                      className={`inline-flex max-w-full min-w-0 items-start gap-1.5 rounded-[var(--ui-radius-panel)] border px-2.5 py-1.5 text-left shadow-sm transition-colors ${
                        editingRemarkIndex === index && isEditingRemark
                          ? 'border-blue-300 bg-blue-50 dark:border-blue-500/55 dark:bg-blue-400/12'
                          : 'border-stone-200 bg-stone-50 hover:border-blue-200 hover:bg-blue-50/70 dark:border-stone-700 dark:bg-stone-800/70 dark:hover:border-blue-500/35 dark:hover:bg-blue-400/10'
                      }`}
                      style={{ borderRadius: chipRadius }}
                      onClick={(e) => {
                        if (isUrlRemark) handleOpenRemarkUrl(remark, e);
                        else beginEditRemark(index, e);
                      }}
                      onDoubleClick={(e) => beginEditRemark(index, e)}
                      title={isUrlRemark ? '单击打开网址，双击修改标签' : '点击修改标签'}
                    >
                      {isUrlRemark ? (
                        <Link className="mt-0.5 w-3 h-3 text-sky-500 dark:text-sky-300 shrink-0" />
                      ) : (
                        <Tag className="mt-0.5 h-3 w-3 shrink-0 text-blue-500 dark:text-blue-300" />
                      )}
                      <span className={`min-w-0 max-w-full whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-[11px] font-medium leading-4 ${
                        isUrlRemark
                          ? 'text-sky-700 underline-offset-2 hover:underline dark:text-sky-300'
                          : 'text-stone-700 dark:text-stone-200'
                      }`}>{remark}</span>
                    </button>
                  );
                })}
                </div>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </motion.div>
  );
}

const areBufferItemCardPropsEqual = (previous: any, next: any) => (
  previous.item === next.item
  && previous.cardWidth === next.cardWidth
  && previous.mediaHeight === next.mediaHeight
  && previous.isResizing === next.isResizing
  && previous.isSelectMode === next.isSelectMode
  && previous.isSelected === next.isSelected
  && previous.preferFullImageSource === next.preferFullImageSource
  && previous.optimizeLargeList === next.optimizeLargeList
  && previous.selectionScopeKey === next.selectionScopeKey
  && previous.actionContext === next.actionContext
);

export default React.memo(BufferItemCard, areBufferItemCardPropsEqual);
