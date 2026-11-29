import { Search, X } from 'lucide-react';
import { useRef, useState, type ComponentProps, type RefObject } from 'react';

export function useWorkbenchSearchDisclosure() {
  const [query, setQuery] = useState('');
  const [expanded, setExpanded] = useState(false);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const dismiss = () => {
    setQuery('');
    setExpanded(false);
    toggleRef.current?.focus();
  };
  return { query, setQuery, expanded, toggleRef, dismiss, toggle: expanded ? dismiss : () => setExpanded(true) };
}

export function WorkbenchSearchToggle({ label, expanded, onToggle, buttonRef }: {
  label: string;
  expanded: boolean;
  onToggle: () => void;
  buttonRef: RefObject<HTMLButtonElement | null>;
}) {
  const title = expanded ? `关闭${label}` : label;
  return (
    <button ref={buttonRef} type="button" className="workbench-icon-button"
      aria-label={title} title={title} aria-expanded={expanded} onClick={onToggle}>
      <Search aria-hidden="true" />
    </button>
  );
}

export function WorkbenchSearchField({ label, placeholder = label, value, onChange, onDismiss, dismissButton, autoFocus, inputRef }: {
  label: string;
  placeholder?: string;
  value: string;
  onChange: (value: string) => void;
  onDismiss?: () => void;
  dismissButton?: boolean;
  autoFocus?: boolean;
  inputRef?: RefObject<HTMLInputElement | null>;
}) {
  const localRef = useRef<HTMLInputElement>(null);
  const ref = inputRef || localRef;
  return (
    <div className="workbench-field workbench-search">
      <Search aria-hidden="true" />
      <input ref={ref} type="search" aria-label={label} placeholder={placeholder} value={value} autoFocus={autoFocus}
        onChange={event => onChange(event.currentTarget.value)}
        onKeyDown={event => {
          if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
          event.preventDefault();
          event.stopPropagation();
          if (onDismiss) {
            onDismiss();
            return;
          }
          onChange('');
          event.currentTarget.blur();
        }} />
      {(dismissButton || value) && <button type="button" className="workbench-icon-button"
        aria-label={`${dismissButton ? '关闭' : '清空'}${label}`}
        onPointerDown={event => event.preventDefault()}
        onClick={dismissButton ? onDismiss : () => { onChange(''); ref.current?.focus(); }}><X aria-hidden="true" /></button>}
    </div>
  );
}

export function WorkbenchSearchDisclosure({ expanded, onOpen, onClose, ...field }: ComponentProps<typeof WorkbenchSearchField> & {
  expanded: boolean;
  onOpen: () => void;
  onClose: () => void;
}) {
  const toggleRef = useRef<HTMLButtonElement>(null);
  if (!expanded) {
    return <WorkbenchSearchToggle label={field.label} expanded={false} buttonRef={toggleRef} onToggle={onOpen} />;
  }
  return <WorkbenchSearchField {...field} autoFocus dismissButton onDismiss={() => {
    onClose();
    requestAnimationFrame(() => toggleRef.current?.focus());
  }} />;
}
