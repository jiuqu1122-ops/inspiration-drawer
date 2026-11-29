import React, { startTransition, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, Plus, Settings2 } from 'lucide-react';

type RoundedSelectOption = {
  value: string;
  label: string;
  hint?: string;
  meta?: string;
  section?: string;
  sectionHint?: string;
  kind?: 'default' | 'action';
  disabled?: boolean;
  hiddenInMenu?: boolean;
};

type RoundedSelectProps = Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'value' | 'onChange' | 'className' | 'title'> & {
  value: string;
  options: RoundedSelectOption[];
  onChange: (value: string) => void;
  className?: string;
  menuClassName?: string;
  optionClassName?: string;
  selectedOptionClassName?: string;
  icon?: React.ReactNode;
  hideLabel?: boolean;
  labelClassName?: string;
  chevronClassName?: string;
  title?: string;
  menuMinWidth?: number;
  menuScale?: number;
  menuPlacement?: 'auto' | 'left';
  inlineMenu?: boolean;
  revealLabelOnHover?: boolean;
  collapsedLabel?: string;
  expandedLabel?: string;
  deferChange?: boolean;
  optionVisual?: 'default' | 'aspect-ratio';
};

const getAspectRatioOptionVisualDimensions = (value: string) => {
  const [rawWidth, rawHeight] = String(value || '')
    .split(/[:x×]/i)
    .map(part => Number(part.trim()));
  const ratio = rawWidth > 0 && rawHeight > 0 ? rawWidth / rawHeight : 1;
  const maxSize = 20;
  const width = ratio >= 1 ? maxSize : maxSize * ratio;
  const height = ratio >= 1 ? maxSize / ratio : maxSize;
  const x = (28 - width) / 2;
  const y = (28 - height) / 2;

  return { width, height, x, y };
};

function AspectRatioOptionVisual({ value, active }: { value: string; active: boolean }) {
  const { width, height, x, y } = getAspectRatioOptionVisualDimensions(value);

  return (
    <svg className="h-7 w-7" viewBox="0 0 28 28" fill="none" aria-hidden="true">
      <rect
        x={x}
        y={y}
        width={width}
        height={height}
        rx={Math.min(3, width / 4, height / 4)}
        fill="currentColor"
        fillOpacity={active ? 0.16 : 0.04}
        stroke="currentColor"
        strokeWidth="1.7"
      />
      {active && (
        <path
          d="m10.2 14.1 2.35 2.3 5.25-5.35"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      )}
    </svg>
  );
}

function RoundedSelect({
  value,
  options,
  onChange,
  className = '',
  menuClassName = '',
  optionClassName = '',
  selectedOptionClassName = '',
  icon,
  hideLabel = false,
  labelClassName = '',
  chevronClassName = '',
  title,
  menuMinWidth,
  menuScale = 1,
  menuPlacement = 'auto',
  inlineMenu = false,
  revealLabelOnHover = false,
  collapsedLabel,
  expandedLabel,
  deferChange = false,
  optionVisual = 'default',
  ...buttonProps
}: RoundedSelectProps) {
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const openedWithKeyboard = useRef(false);
  const [menuStyle, setMenuStyle] = useState<React.CSSProperties>({});
  const selected = options.find(option => option.value === value) || options[0];

  const updateMenuPosition = () => {
    if (inlineMenu) return;
    const button = buttonRef.current;
    if (!button) return;
    const rect = button.getBoundingClientRect();
    const scale = Math.max(0.05, Number(menuScale) || 1);
    const minWidth = Math.max(menuMinWidth || 0, rect.width / scale);
    const visualMinWidth = minWidth * scale;
    const estimatedHeight = Math.min(380, Math.max(56, options.length * 52 + 14));
    const visualEstimatedHeight = estimatedHeight * scale;
    if (menuPlacement === 'left') {
      const left = Math.max(8, rect.left - visualMinWidth - 8 * scale);
      const top = Math.min(
        Math.max(8, rect.top + rect.height / 2 - visualEstimatedHeight / 2),
        Math.max(8, window.innerHeight - visualEstimatedHeight - 8),
      );
      setMenuStyle({
        left,
        top,
        width: minWidth,
        minWidth,
        maxWidth: minWidth,
        maxHeight: Math.min(380, (window.innerHeight - 16) / scale),
        transform: scale === 1 ? undefined : `scale(${scale})`,
        transformOrigin: 'right center',
      });
      return;
    }

    const availableBelow = window.innerHeight - rect.bottom - 8 * scale;
    const openUp = availableBelow < visualEstimatedHeight && rect.top > availableBelow;
    const left = Math.min(
      Math.max(8, rect.left),
      Math.max(8, window.innerWidth - visualMinWidth - 8),
    );

    if (openUp) {
      setMenuStyle({
        left,
        top: undefined,
        bottom: Math.max(8, window.innerHeight - rect.top + 6 * scale),
        minWidth,
        maxHeight: Math.min(380, (rect.top - 14) / scale),
        transform: scale === 1 ? undefined : `scale(${scale})`,
        transformOrigin: 'left bottom',
      });
      return;
    }

    setMenuStyle({
      left,
      top: Math.min(window.innerHeight - 8, rect.bottom + 6 * scale),
      bottom: undefined,
      minWidth,
      maxHeight: Math.min(380, (window.innerHeight - rect.bottom - 14) / scale),
      transform: scale === 1 ? undefined : `scale(${scale})`,
      transformOrigin: 'left top',
    });
  };

  useLayoutEffect(() => {
    if (!open) return;
    updateMenuPosition();
  }, [open, options.length, menuScale, menuPlacement]);

  useLayoutEffect(() => {
    if (open && openedWithKeyboard.current) {
      menuRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true });
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (buttonRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (inlineMenu && buttonRef.current?.closest('dialog')?.contains(document.activeElement)) {
        event.preventDefault();
        event.stopPropagation();
      }
      if (menuRef.current?.contains(document.activeElement)) buttonRef.current?.focus({ preventScroll: true });
      setOpen(false);
    };
    const handleLayoutChange = () => updateMenuPosition();

    document.addEventListener('pointerdown', handlePointerDown, true);
    document.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('resize', handleLayoutChange);
    window.addEventListener('scroll', handleLayoutChange, true);

    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true);
      document.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('resize', handleLayoutChange);
      window.removeEventListener('scroll', handleLayoutChange, true);
    };
  }, [open, menuScale, menuPlacement, inlineMenu]);

  const hasSwappedLabel = !hideLabel && (collapsedLabel || expandedLabel);
  const menuUsesDarkTheme = !!buttonRef.current?.closest('.dark');
  const menuBelongsToDrawerSettings = !!buttonRef.current?.closest('[data-drawer-settings-panel="true"]');
  const labelClasses = hideLabel
    ? 'sr-only'
    : hasSwappedLabel
      ? `relative min-w-0 flex-1 truncate whitespace-nowrap ${labelClassName}`
    : revealLabelOnHover
      ? `min-w-0 flex-none truncate whitespace-nowrap max-w-0 opacity-0 transition-[max-width,opacity] duration-200 group-hover/rounded-select:max-w-[98px] group-hover/rounded-select:opacity-100 ${labelClassName}`
      : `min-w-0 flex-1 truncate ${labelClassName}`;
  const chevronClasses = `${chevronClassName || 'h-3.5 w-3.5'} shrink-0 transition-all ${open ? 'rotate-180' : ''} ${revealLabelOnHover ? 'max-w-0 opacity-0 group-hover/rounded-select:max-w-3 group-hover/rounded-select:opacity-100' : ''}`;
  const menuOptions = options.filter(option => !option.hiddenInMenu);
  const actionOptions = menuOptions.filter(option => option.kind === 'action');
  const regularOptions = menuOptions.filter(option => option.kind !== 'action');
  const renderOption = (option: RoundedSelectOption, index: number, list: RoundedSelectOption[]) => {
    const active = option.value === value;
    const showSection = option.section && option.section !== list[index - 1]?.section;
    const isAction = option.kind === 'action';
    const isDisabled = option.disabled === true;
    const usesAspectRatioVisual = optionVisual === 'aspect-ratio' && !isAction;
    const ActionIcon = /manage|管理/i.test(option.value + option.label) ? Settings2 : Plus;

    return (
      <React.Fragment key={option.value}>
        {showSection && (
          <div className="px-3 pb-1.5 pt-2.5 first:pt-1.5">
            <div className="flex items-baseline justify-between gap-3 border-b border-stone-100 pb-1.5 dark:border-white/8">
              <span className="rounded-select-section-label text-[9px] font-black uppercase tracking-[0.12em] text-stone-400 dark:text-stone-500">{option.section}</span>
              {option.sectionHint && (
                <span className="rounded-select-section-hint min-w-0 truncate text-[9px] font-semibold text-stone-400/80 dark:text-stone-500/80">
                  {option.sectionHint}
                </span>
              )}
            </div>
          </div>
        )}
        <button
          type="button"
          disabled={isDisabled}
          aria-disabled={isDisabled}
          data-rounded-select-active={active || undefined}
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            if (isDisabled) return;
            setOpen(false);
            if (deferChange) {
              startTransition(() => onChange(option.value));
            } else {
              onChange(option.value);
            }
          }}
          className={`group/rounded-select-option flex w-full min-w-0 items-center gap-2.5 overflow-hidden rounded-[var(--ui-radius-menu-inner)] px-2.5 py-2 text-left transition-colors ${
            isDisabled
              ? 'cursor-not-allowed text-stone-400 opacity-45 dark:text-stone-500'
              : active
              ? (selectedOptionClassName || 'bg-stone-900 text-white dark:bg-stone-100 dark:text-stone-900')
              : isAction
                ? 'text-stone-700 hover:bg-stone-100 dark:text-stone-200 dark:hover:bg-white/8'
                : 'hover:bg-stone-100/78 dark:hover:bg-white/8'
          } ${optionClassName}`}
        >
          <span className={`flex h-7 w-7 shrink-0 items-center justify-center transition-colors ${
            usesAspectRatioVisual
              ? `rounded-none border border-transparent bg-transparent ${active ? 'text-current' : 'text-stone-500 dark:text-stone-300'}`
              : active
              ? 'rounded-[var(--ui-radius-control)] border border-white/20 bg-white/14 text-current dark:border-stone-900/10 dark:bg-stone-900/10'
              : isAction
                ? 'rounded-[var(--ui-radius-control)] border border-stone-200 bg-white text-stone-500 group-hover/rounded-select-option:border-stone-300 dark:border-white/10 dark:bg-white/6 dark:text-stone-300'
                : 'rounded-[var(--ui-radius-control)] border border-stone-200/80 bg-stone-50 text-stone-400 group-hover/rounded-select-option:border-stone-300 dark:border-white/10 dark:bg-white/6 dark:text-stone-400'
          }`}>
            {usesAspectRatioVisual ? (
              <AspectRatioOptionVisual value={option.value} active={active} />
            ) : active ? (
              <Check className="h-3.5 w-3.5" strokeWidth={2.7} />
            ) : isAction ? (
              <ActionIcon className="h-3.5 w-3.5" strokeWidth={2.4} />
            ) : (
              <span className="h-1.5 w-1.5 rounded-full bg-current opacity-70" />
            )}
          </span>
          <span className="min-w-0 flex-1 overflow-hidden">
            <span className="block truncate text-[12px] font-black leading-4">{option.label}</span>
            {option.hint && (
              <span className={`rounded-select-option-hint mt-0.5 block truncate text-[10px] font-medium leading-4 ${
                active
                  ? 'text-current opacity-70'
                  : 'text-stone-400 dark:text-stone-500'
              }`}>
                {option.hint}
              </span>
            )}
          </span>
          {option.meta && (
            <span className={`rounded-select-option-meta shrink-0 rounded-[var(--ui-radius-control)] px-1.5 py-0.5 text-[9px] font-black ${
              active
                ? 'bg-white/18 text-current dark:bg-stone-900/15'
                : 'bg-stone-100 text-stone-500 dark:bg-white/8 dark:text-stone-400'
            }`}>
              {option.meta}
            </span>
          )}
        </button>
      </React.Fragment>
    );
  };

  const menu = open && (
    <div className={inlineMenu ? undefined : menuUsesDarkTheme ? 'drawer-theme dark' : 'drawer-theme'}>
      <div ref={menuRef} data-canvas-floating-layer="true" data-rounded-select-menu="true"
        data-drawer-settings-portal={menuBelongsToDrawerSettings ? 'true' : undefined}
        style={inlineMenu ? undefined : menuStyle}
        className={`overflow-y-auto overflow-x-hidden text-[11px] ${inlineMenu ? 'absolute' : 'fixed z-[1000000]'} ${menuClassName}`}
        onMouseDown={e => { e.preventDefault(); e.stopPropagation(); }}>
        <div className="grid gap-0.5">
          {regularOptions.map((option, index) => renderOption(option, index, regularOptions))}
        </div>
        {actionOptions.length > 0 && (
          <div className="mt-1.5 border-t border-stone-100 pt-1.5 dark:border-white/8">
            <div className="grid gap-0.5">
              {actionOptions.map((option, index) => renderOption(option, index, actionOptions))}
            </div>
          </div>
        )}
      </div>
    </div>
  );

  return (
    <>
      <button
        {...buttonProps}
        ref={buttonRef}
        type="button"
        title={title}
        aria-expanded={open}
        onMouseDown={(e) => {
          e.preventDefault();
          e.stopPropagation();
        }}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          openedWithKeyboard.current = e.detail === 0;
          setOpen(prev => !prev);
        }}
        className={`inline-flex min-w-0 items-center transition-colors ${revealLabelOnHover || hasSwappedLabel ? 'group/rounded-select gap-0 overflow-hidden hover:gap-1.5' : 'gap-1.5'} ${className}`}
      >
        {icon}
        <span className={labelClasses}>
          {hasSwappedLabel ? (
            <>
              <span className="block truncate group-hover/rounded-select:hidden">{collapsedLabel || selected?.label || ''}</span>
              <span className="hidden truncate group-hover/rounded-select:block">{expandedLabel || selected?.label || ''}</span>
            </>
          ) : selected?.label || ''}
        </span>
        <ChevronDown className={chevronClasses} />
      </button>
      {inlineMenu ? menu : open && createPortal(menu, document.body)}
    </>
  );
}

export { RoundedSelect, getAspectRatioOptionVisualDimensions };
export type { RoundedSelectOption };
