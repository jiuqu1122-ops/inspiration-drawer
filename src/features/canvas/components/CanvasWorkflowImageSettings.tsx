import { SlidersHorizontal } from 'lucide-react';
import { useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { RoundedSelect, type RoundedSelectOption } from '../../../components/RoundedSelect';
import { CANVAS_AI_NODE_SELECT_MENU_CLASS } from '../../../components/canvasAiNodeControlStyles';
import { getCanvasWorkflowTemplateFromNode } from '../../../utils/canvasItemSelectors';
import type { CanvasImageItem } from '../../canvasModel';
import type { CanvasWorkflowTemplate } from '../../canvasTemplates';
import { getWorkflowImageSettings, workflowImageNodes, type WorkflowImageField } from '../canvasWorkflowImageSettings';

type Props = {
  workflow: CanvasWorkflowTemplate;
  modelOptions: RoundedSelectOption[];
  disabled: boolean;
  getItem: () => CanvasImageItem;
  onChange: (workflow: CanvasWorkflowTemplate) => void;
};

const fields = [['model', '模型'], ['aspectRatio', '比例'], ['resolution', '清晰度']] as const;
const menuClass = CANVAS_AI_NODE_SELECT_MENU_CLASS + ' workflow-image-choices max-w-[min(320px,calc(100vw-16px))]';
const triggerClass = 'h-8 min-w-0 rounded-lg px-2 text-[13px] text-stone-500 hover:bg-black/5 dark:text-white/70 dark:hover:bg-white/10 disabled:opacity-60';

export function CanvasWorkflowImageSettings({ workflow, modelOptions, disabled, getItem, onChange }: Props) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const openedWithKeyboard = useRef(false);
  const [open, setOpen] = useState(false);
  const [target, setTarget] = useState('');
  const images = workflowImageNodes(workflow);
  const settings = open && !disabled ? getWorkflowImageSettings(workflow, modelOptions, target) : null;
  const visible = Boolean(settings);

  useLayoutEffect(() => {
    if (!visible) {
      if (open) setOpen(false);
      return;
    }
    const position = () => {
      const el = panel.current;
      const anchor = trigger.current?.getBoundingClientRect();
      if (!el || !anchor) return;
      const above = anchor.top - el.offsetHeight - 8;
      const top = above >= 8 ? above : Math.min(anchor.bottom + 8, window.innerHeight - el.offsetHeight - 8);
      el.style.left = Math.max(8, Math.min(anchor.left, window.innerWidth - el.offsetWidth - 8)) + 'px';
      el.style.top = Math.max(8, top) + 'px';
    };
    const closeOutside = (event: Event) => {
      const el = event.target;
      if (!(el instanceof Element) || trigger.current?.contains(el) || panel.current?.contains(el)
        || el.closest('.workflow-image-choices')) return;
      setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || panel.current?.querySelector('[aria-expanded="true"]')) return;
      event.stopPropagation();
      setOpen(false);
      trigger.current?.focus({ preventScroll: true });
    };
    position();
    // The toolbar moves when the node changes aspect or the canvas transforms.
    // CSS transforms alone don't notify ResizeObserver. Watch only this anchor's
    // ancestor chain while open, independently of focus and outside-click handling.
    const followAnchor = () => {
      const el = panel.current;
      if (!el) return;
      const { left, top } = el.style;
      position();
      // RoundedSelect portals its menu separately and tracks ancestor scroll.
      // Notify it only when a transform moved its button without a scroll event.
      if ((left !== el.style.left || top !== el.style.top) && el.querySelector('[aria-expanded="true"]')) {
        el.dispatchEvent(new Event('scroll'));
      }
    };
    const resize = new ResizeObserver(followAnchor);
    const transforms = new MutationObserver(followAnchor);
    if (panel.current) resize.observe(panel.current);
    for (let node: HTMLElement | null = trigger.current; node; node = node.parentElement) {
      resize.observe(node);
      transforms.observe(node, { attributeFilter: ['style', 'class'] });
      if (node.hasAttribute('data-canvas-content-layer')) break;
    }
    if (openedWithKeyboard.current) panel.current?.focus({ preventScroll: true });
    document.addEventListener('pointerdown', closeOutside, true);
    document.addEventListener('focusin', closeOutside, true);
    document.addEventListener('wheel', closeOutside, true);
    document.addEventListener('keydown', escape, true);
    window.addEventListener('resize', position);
    window.addEventListener('scroll', position, true);
    return () => {
      resize.disconnect();
      transforms.disconnect();
      document.removeEventListener('pointerdown', closeOutside, true);
      document.removeEventListener('focusin', closeOutside, true);
      document.removeEventListener('wheel', closeOutside, true);
      document.removeEventListener('keydown', escape, true);
      window.removeEventListener('resize', position);
      window.removeEventListener('scroll', position, true);
    };
  }, [visible, open]);

  if (!images.length) return null;
  const change = (field: WorkflowImageField, value: string) => {
    const item = getItem();
    const latest = getCanvasWorkflowTemplateFromNode(item);
    if (!latest || latest.id !== workflow.id || item.ai?.status === 'working' || item.ai?.status === 'recovery') return;
    const next = getWorkflowImageSettings(latest, modelOptions, target)?.change(field, value);
    if (next && next !== latest) onChange(next);
  };

  return <>
    <button ref={trigger} type="button" data-canvas-edit-control="true"
      title="工作流图片设置" aria-label="工作流图片设置" aria-expanded={visible}
      aria-controls={visible ? id : undefined} aria-haspopup="dialog" disabled={disabled}
      className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-stone-600 hover:bg-black/5 aria-expanded:bg-black/5 disabled:opacity-40 dark:text-white/75 dark:hover:bg-white/10 dark:aria-expanded:bg-white/10"
      onPointerDown={event => event.stopPropagation()} onMouseDown={event => event.stopPropagation()}
      onClick={event => {
        event.stopPropagation();
        openedWithKeyboard.current = event.detail === 0;
        setTarget('');
        setOpen(!open);
      }}>
      <SlidersHorizontal size={16} aria-hidden="true" />
    </button>
    {settings && createPortal(
      <div className={trigger.current?.closest('.dark') ? 'drawer-theme dark' : 'drawer-theme'}>
        <div ref={panel} id={id} role="dialog" aria-label="工作流图片设置" tabIndex={-1}
          data-canvas-floating-layer="true" data-canvas-edit-control="true"
          className="fixed z-[999999] w-[288px] max-w-[calc(100vw-16px)] max-h-[calc(100vh-16px)] overflow-y-auto rounded-[var(--ui-radius-card)] border bg-white px-3 py-2 text-[13px] shadow-xl outline-none dark:bg-stone-900"
          onPointerDown={event => event.stopPropagation()} onMouseDown={event => event.stopPropagation()}
          onClick={event => event.stopPropagation()} onDoubleClick={event => event.stopPropagation()}
          onWheel={event => event.stopPropagation()} onContextMenu={event => event.stopPropagation()}>
          <div className="mb-1 flex h-8 items-center justify-between gap-2 pl-1">
            <strong className="shrink-0 font-semibold">图像生成</strong>
            {images.length > 1 && <RoundedSelect aria-label="应用范围" value={target}
              options={[{ value: '', label: '全部 ' + images.length + ' 个图片节点' },
                ...images.map((node, index) => ({ value: node.id, label: (index + 1) + '. ' + (node.item.name || node.ai.presetLabel || '图片节点') }))]}
              onChange={setTarget} menuMinWidth={210} menuClassName={menuClass}
              className={triggerClass + ' max-w-[172px] text-xs'} labelClassName="text-right" />}
          </div>
          {fields.map(([field, label]) => {
            const { options, value, fallback } = settings[field];
            const display = options.find(option => option.value === value)?.label || fallback;
            return <div key={field} className="flex h-9 items-center justify-between gap-2 pl-1">
              <span className="shrink-0">{label}</span>
              <RoundedSelect value={value} aria-label={label} title={display}
                options={options.some(option => option.value === value) ? options
                  : [{ value, label: display, hiddenInMenu: true }, ...options]}
                disabled={!options.length} onChange={value => change(field, value)}
                className={triggerClass + ' max-w-[192px] flex-1'} labelClassName="text-right"
                menuMinWidth={204} menuClassName={menuClass}
                optionVisual={field === 'aspectRatio' ? 'aspect-ratio' : 'default'} />
            </div>;
          })}
        </div>
      </div>, document.body)}
  </>;
}
