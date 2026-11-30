import { ChevronRight, Check } from 'lucide-react';
import { useLayoutEffect, useRef, type KeyboardEvent, type ReactNode } from 'react';

export type HistoryMenuItem = {
  label: string;
  icon?: ReactNode;
  action: () => void;
  submenu?: boolean;
  checked?: boolean;
  divider?: boolean;
  danger?: boolean;
  disabled?: boolean;
};

export function ChatHistoryPopover({ anchor, items, heading, submenu, onBack, onClose, label = '会话侧边栏操作', align = 'start', point }: {
  anchor: HTMLElement;
  point?: { x: number; y: number };
  label?: string;
  align?: 'start' | 'end';
  items: HistoryMenuItem[];
  heading?: ReactNode;
  submenu?: { label: string; items: HistoryMenuItem[] };
  onBack: () => void;
  onClose: (restoreFocus?: boolean) => void;
}) {
  const popupRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const submenuRef = useRef<HTMLDivElement>(null);
  const submenuAnchor = useRef<HTMLButtonElement | null>(null);
  const focusSubmenu = useRef(false);
  const hoverTimer = useRef(0);
  const positionRef = useRef<() => void>(() => {});

  useLayoutEffect(() => {
    const popup = popupRef.current!;
    const menu = menuRef.current!;
    const position = () => {
      if (!anchor.getClientRects().length) {
        onClose(false);
        return;
      }
      const edge = 8;
      const gap = 6;
      const rect = anchor.getBoundingClientRect();
      const clampX = (value: number, width: number) => Math.max(edge, Math.min(value, window.innerWidth - width - edge));
      const clampY = (value: number, height: number) => Math.max(edge, Math.min(value, window.innerHeight - height - edge));
      menu.style.left = clampX(point?.x ?? (align === 'end' ? rect.right - menu.offsetWidth : rect.left), menu.offsetWidth) + 'px';
      const top = rect.bottom + gap + menu.offsetHeight > window.innerHeight - edge && rect.top - gap - menu.offsetHeight >= edge
        ? rect.top - gap - menu.offsetHeight : rect.bottom + gap;
      menu.style.top = clampY(point?.y ?? top, menu.offsetHeight) + 'px';
      const child = submenuRef.current;
      const trigger = submenuAnchor.current;
      if (child && trigger) {
        const menuRect = menu.getBoundingClientRect();
        const right = menuRect.right - 2;
        const left = menuRect.left - child.offsetWidth + 2;
        const childX = right + child.offsetWidth <= window.innerWidth - edge || left < edge && right < window.innerWidth - menuRect.left
          ? right : left;
        child.style.left = clampX(childX, child.offsetWidth) + 'px';
        child.style.top = clampY(trigger.getBoundingClientRect().top - 4, child.offsetHeight) + 'px';
      }
    };
    positionRef.current = position;
    const outside = (event: PointerEvent) => {
      const path = event.composedPath();
      if (!path.includes(anchor) && !path.includes(popup)) onClose(false);
    };
    popup.showPopover();
    position();
    menu.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true });
    const observer = new ResizeObserver(position);
    observer.observe(menu);
    window.addEventListener('resize', position);
    window.addEventListener('scroll', position, true);
    document.addEventListener('pointerdown', outside, true);
    return () => {
      window.clearTimeout(hoverTimer.current);
      observer.disconnect();
      window.removeEventListener('resize', position);
      window.removeEventListener('scroll', position, true);
      document.removeEventListener('pointerdown', outside, true);
      if (popup.matches(':popover-open')) popup.hidePopover();
    };
  }, [anchor, align, point, onClose]);

  useLayoutEffect(() => {
    positionRef.current();
    if (submenu && focusSubmenu.current) {
      submenuRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true });
    }
    focusSubmenu.current = false;
  }, [submenu?.label]);

  const back = () => {
    window.clearTimeout(hoverTimer.current);
    submenuAnchor.current?.focus({ preventScroll: true });
    onBack();
  };
  const handleKeys = (event: KeyboardEvent<HTMLDivElement>, inSubmenu: boolean) => {
    const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));
    const active = buttons.indexOf(document.activeElement as HTMLButtonElement);
    switch (event.key) {
      case 'Escape':
        event.preventDefault();
        event.stopPropagation();
        if (inSubmenu) back();
        else onClose();
        break;
      case 'Tab':
        onClose();
        break;
      case 'ArrowLeft':
        if (inSubmenu) { event.preventDefault(); back(); }
        break;
      case 'ArrowRight':
        if (buttons[active]?.getAttribute('aria-haspopup') === 'menu') {
          event.preventDefault();
          buttons[active].click();
        }
        break;
      case 'ArrowDown':
      case 'ArrowUp':
      case 'Home':
      case 'End': {
        event.preventDefault();
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
          : (active + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
        buttons[next]?.focus();
        break;
      }
    }
  };
  const renderItems = (rows: HistoryMenuItem[], inSubmenu: boolean) => rows.map(item => {
    const expanded = item.submenu && submenu?.label === item.label;
    return <div key={item.label} className="workbench-history-menu__entry" role="none">
      {item.divider && <hr role="separator" />}
      <button type="button" role={item.checked === undefined ? 'menuitem' : 'menuitemcheckbox'}
        aria-checked={item.checked} aria-haspopup={item.submenu ? 'menu' : undefined} aria-expanded={item.submenu ? Boolean(expanded) : undefined}
        className="workbench-history-menu__item" data-danger={item.danger || undefined} disabled={item.disabled}
        {...(!inSubmenu && { onPointerEnter: (event: React.PointerEvent<HTMLButtonElement>) => {
          if (event.pointerType !== 'mouse' && event.pointerType !== 'pen') return;
          window.clearTimeout(hoverTimer.current);
          const trigger = event.currentTarget;
          hoverTimer.current = window.setTimeout(() => {
            if (item.submenu && !item.disabled) {
              submenuAnchor.current = trigger;
              item.action();
            } else onBack();
          }, 100);
        } })}
        onClick={event => {
          window.clearTimeout(hoverTimer.current);
          if (item.submenu) {
            submenuAnchor.current = event.currentTarget;
            if (expanded) {
              submenuRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true });
              return;
            }
            focusSubmenu.current = true;
          }
          item.action();
        }} tabIndex={-1}>
        {item.icon}
        <span>{item.label}</span>
        {item.checked && <Check className="workbench-history-menu__end" />}
        {item.submenu && <ChevronRight className="workbench-history-menu__end" />}
      </button>
    </div>;
  });

  return <div ref={popupRef} popover="manual" className="workbench-history-menu">
    <div ref={menuRef} className="workbench-history-menu__surface" role="menu" aria-label={label}
      onPointerLeave={() => window.clearTimeout(hoverTimer.current)} onKeyDown={event => handleKeys(event, false)}>
      {heading}
      {renderItems(items, false)}
    </div>
    {submenu && <div ref={submenuRef} className="workbench-history-menu__surface workbench-history-menu__submenu"
      role="menu" aria-label={submenu.label} onPointerEnter={() => window.clearTimeout(hoverTimer.current)}
      onKeyDown={event => handleKeys(event, true)}>
      {renderItems(submenu.items, true)}
    </div>}
  </div>;
}

export function ChatHistoryDialog({ title, children, onDismiss, dismissDisabled }: {
  title: string;
  children: ReactNode;
  onDismiss: () => void;
  dismissDisabled: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    dialog.querySelector<HTMLInputElement>('input')?.select();
    return () => { if (dialog.open) dialog.close(); };
  }, []);
  return <dialog ref={ref} className="workbench-history-dialog" aria-label={title}
    onCancel={event => {
      event.preventDefault();
      event.stopPropagation();
      if (!dismissDisabled) onDismiss();
    }}
    onKeyDown={event => { if (event.key === 'Escape') event.stopPropagation(); }}>
    {children}
  </dialog>;
}
