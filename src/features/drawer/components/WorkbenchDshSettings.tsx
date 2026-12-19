import { ChevronRight, Settings2 } from 'lucide-react';
import { createContext, useContext } from 'react';
import type { WorkbenchPluginEntry } from './WorkbenchPluginWorkspace';

export const isDshSettingsPanel = (id: string) => id.startsWith('dsh-settings:');

// The workspace owns the native window. Settings links reuse its live catalog
// and selection rather than starting a second guest or guessing plugin URLs.
export const WorkbenchDshSettings = createContext<{
  entries: WorkbenchPluginEntry[];
  open: (id: string) => void;
  error: string;
  retry: () => void;
} | null>(null);

export function WorkbenchDshSettingsLinks() {
  const panels = useContext(WorkbenchDshSettings);
  if (!panels) return null;
  const entries = panels.entries.filter(entry => isDshSettingsPanel(entry.id));
  if (!entries.length && !panels.error) return null;
  return <section className="workbench-dsh-settings" aria-label="DSH 设置">
    <h4>DSH 设置</h4>
    {panels.error ? <div className="workbench-harness-settings__form">
      <p role="alert">{panels.error}</p>
      <button type="button" className="workbench-control" onClick={panels.retry}>重试</button>
    </div> : entries.map(entry => <button key={entry.id} type="button" className="workbench-panel__item"
      onClick={() => panels.open(entry.id)}>
      <Settings2 className="workbench-panel__item-icon" aria-hidden="true" />
      <span>{entry.title}</span>
      <ChevronRight className="workbench-panel__item-icon" aria-hidden="true" />
    </button>)}
  </section>;
}
