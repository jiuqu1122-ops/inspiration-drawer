import { APP_DISPLAY_NAME } from '../../../app/appBrand';
import { ArrowLeft, Cable, Database, History, Keyboard, Laptop, Plug2, Puzzle, Sun, Wallet } from 'lucide-react';
import type { ReactNode } from 'react';
import { RoundedSelect } from '../../../components/RoundedSelect';
import { WorkbenchHarnessSettings } from './WorkbenchHarnessSettings';
import { removeDrawerTheme, setDrawerVisualStyle, useDrawerVisualStyle } from '../drawerVisualStyle';

export type WorkbenchTheme = 'light' | 'dark' | 'system';
export type WorkbenchAppearance = { theme: WorkbenchTheme; onThemeChange: (theme: WorkbenchTheme) => void };

const groups = [
  { title: '账户', items: [
    { id: 'license', title: '账户与额度', icon: Wallet, description: '管理登录、授权、积分和使用记录。' },
  ] },
  { title: '应用', items: [
    { id: 'appearance', title: '外观', icon: Sun, description: '调整工作台的颜色、字号和抽屉布局。' },
    { id: 'shortcuts', title: '快捷键', icon: Keyboard, description: `从桌面快速打开 ${APP_DISPLAY_NAME}、画布、便签和截图工具。` },
    { id: 'system', title: '存储与系统', icon: Database, description: '管理本地数据、应用启动和桌面行为。' },
  ] },
  { title: 'AI', items: [
    { id: 'design-memory', title: '设计记忆', icon: History, description: '查看和管理 Chat 可用的设计记忆。' },
  ] },
  { title: '集成', items: [
    { id: 'harness-plugins', title: 'Harness 插件', icon: Puzzle, description: '安装、启停和重新加载 Harness 插件。' },
    { id: 'harness-mcp', title: 'MCP 服务器', icon: Plug2, description: '管理 stdio 和 Streamable HTTP 服务器。' },
    { id: 'rhino-plugin', title: 'Rhino 插件', icon: Cable, description: `在 Rhino 中连接 ${APP_DISPLAY_NAME}。` },
    { id: 'browser-extension', title: '浏览器扩展', icon: Laptop, description: '配置网页素材收集。' },
  ] },
];

const themeModes: { id: WorkbenchTheme; label: string }[] = [
  { id: 'light', label: '浅色' },
  { id: 'dark', label: '深色' },
  { id: 'system', label: '跟随系统' },
];

export function WorkbenchThemePicker({ theme, onThemeChange }: WorkbenchAppearance) {
  const { activeId, activeTheme, themes } = useDrawerVisualStyle();
  return (
    <>
    <div className="workbench-settings__row">
      <div><h4>主题模式</h4><p>选择浅色、深色，或跟随 Windows 设置。</p></div>
      <div className="workbench-theme-options" role="group" aria-label="主题模式">
        {themeModes.map(({ id, label }) => (
          <button key={id} type="button" aria-pressed={theme === id} onClick={() => onThemeChange(id)}>
            <span className="workbench-theme-sample" data-theme={id} aria-hidden="true"><i /><i /><i /></span>
            <span>{label}</span>
          </button>
        ))}
      </div>
    </div>
    {themes.length > 0 && <div className="workbench-settings__row">
      <div><h4>界面风格</h4><p>切换在对话中生成的原生主题。</p></div>
      <div className="workbench-picker-group">
        <RoundedSelect aria-label="界面风格" value={activeId} onChange={setDrawerVisualStyle}
          className="workbench-control workbench-control--outlined workbench-picker workbench-picker--theme" menuClassName="workbench-picker-menu" menuMinWidth={180}
          options={[{ value: '', label: '默认' }, ...themes.map(theme => ({ value: theme.id, label: theme.name }))]} />
        {activeTheme && <button className="workbench-control" type="button" aria-label={`移除主题 ${activeTheme.name}`} onClick={() => removeDrawerTheme(activeTheme.id)}>移除</button>}
      </div>
    </div>}
    </>
  );
}

const sections = groups.flatMap(group => group.items);

export function resolveWorkbenchSettingsSection(id: string) {
  return sections.find(item => item.id === id) ?? sections.find(item => item.id === 'appearance')!;
}

export function WorkbenchSettings({ active, onChange, onClose, children }: {
  active: ReturnType<typeof resolveWorkbenchSettingsSection>;
  onChange: (value: string) => void;
  onClose: () => void;
  children: ReactNode;
}) {
  return (
    <section className="workbench-settings" aria-label="设置">
      <aside className="workbench-settings__sidebar">
        <header className="workbench-settings__header">
          <button type="button" onClick={onClose} aria-label="返回工作台" title="返回工作台"><ArrowLeft size={16} /></button>
          <h2>设置</h2>
        </header>
        <nav className="workbench-settings__nav" aria-label="设置分区">
          {groups.map(group => (
            <section key={group.title}>
              <h3>{group.title}</h3>
              {group.items.map(({ id, title, icon: Icon }) => (
                <button type="button" key={id} onClick={() => onChange(id)} aria-current={active.id === id ? 'page' : undefined}>
                  <Icon size={16} />{title}
                </button>
              ))}
            </section>
          ))}
        </nav>
      </aside>
      <div className="workbench-settings__view">
        <div className="workbench-settings__content" data-settings-current={active.id}>
          <header className="workbench-settings__section-header">
            <h3>{active.title}</h3>
            <p>{active.description}</p>
          </header>
          {children}
          {active.id === 'harness-plugins' && <WorkbenchHarnessSettings key={active.id} mode="plugins" />}
          {active.id === 'harness-mcp' && <WorkbenchHarnessSettings key={active.id} mode="mcp" />}
        </div>
      </div>
    </section>
  );
}
