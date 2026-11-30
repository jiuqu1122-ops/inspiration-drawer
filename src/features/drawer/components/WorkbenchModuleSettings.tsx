import { ArrowDown, ArrowUp } from 'lucide-react';
import { createContext, useContext } from 'react';
import { RoundedSelect } from '../../../components/RoundedSelect';
import { workbenchModuleLabels, type ModuleLayout, type ModuleProvider, type ModuleProviders } from '../workbenchModulePreferences';

export const WorkbenchModuleConfiguration = createContext<{
  workspace: string;
  layout: ModuleLayout;
  providers: ModuleProviders;
  update: (layout: ModuleLayout) => void;
  reset: () => void;
} | null>(null);

const providerValue = ({ bundle, entry }: ModuleProvider) => JSON.stringify([bundle, entry.id]);

export function WorkbenchModuleSettings() {
  const configuration = useContext(WorkbenchModuleConfiguration);
  if (!configuration) return null;
  const { workspace, layout, providers, update, reset } = configuration;
  const move = (index: number, offset: number) => {
    const order = [...layout.order];
    const [id] = order.splice(index, 1);
    order.splice(index + offset, 0, id);
    update({ ...layout, order });
  };
  return <>
    <div className="workbench-settings__row">
      <div><h4>当前工作区</h4><p>{workspace || '未绑定工作区 · 默认布局'}</p></div>
      <button type="button" className="workbench-control workbench-control--outlined" onClick={reset}>恢复默认</button>
    </div>
    {layout.order.map((id, index) => {
      const label = workbenchModuleLabels[id];
      const selected = layout.selections[id];
      const options = providers[id];
      const current = typeof selected === 'object'
        ? options.find(option => option.bundle === selected.bundle && option.entry.id === selected.panel)
        : undefined;
      const missing = typeof selected === 'object' && !current;
      return <div key={id} className="workbench-settings__row">
        <div><h4>{label}</h4>{missing && <p>替换插件暂不可用，当前使用内置页面。</p>}</div>
        <div className="workbench-picker-group">
          <RoundedSelect aria-label={label + '模块'} value={current ? providerValue(current) : selected === 'off' ? 'off' : 'builtin'}
            className="workbench-control workbench-control--outlined workbench-picker" menuClassName="workbench-picker-menu" menuMinWidth={200}
            onChange={value => {
              const option = options.find(provider => providerValue(provider) === value);
              const selection = option ? { bundle: option.bundle, panel: option.entry.id }
                : value === 'off' ? 'off' : 'builtin';
              update({ ...layout, selections: { ...layout.selections, [id]: selection } });
            }}
            options={[
              { value: 'builtin', label: '内置页面' }, { value: 'off', label: '停用入口' },
              ...options.map(provider => ({ value: providerValue(provider), label: provider.entry.title + '（' + provider.bundle + '）' })),
            ]} />
          <button type="button" className="workbench-control" disabled={index === 0} onClick={() => move(index, -1)}
            aria-label={'上移' + label}><ArrowUp size={15} /></button>
          <button type="button" className="workbench-control" disabled={index === layout.order.length - 1} onClick={() => move(index, 1)}
            aria-label={'下移' + label}><ArrowDown size={15} /></button>
        </div>
      </div>;
    })}
  </>;
}
