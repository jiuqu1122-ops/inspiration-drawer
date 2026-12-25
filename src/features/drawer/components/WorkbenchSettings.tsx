import { isTauri } from '@tauri-apps/api/core';
import { setDrawerChatStatusPlugin, useDrawerChatStatusPlugin, useDrawerNativeExtensions } from '../drawerNativeExtensions';
import { ThemeViewPicker } from './WorkbenchThemeViews';
import { APP_DISPLAY_NAME } from '../../../app/appBrand';
import { ArrowLeft, Building2, Cable, Database, Github, History, Keyboard, Laptop, LayoutList, PawPrint, Plug2, Puzzle, ReceiptText, Sun, Wallet, Wifi } from 'lucide-react';
import type { ReactNode } from 'react';
import { RoundedSelect } from '../../../components/RoundedSelect';
import { WorkbenchHarnessSettings } from './WorkbenchHarnessSettings';
import { WorkbenchPriceList } from './WorkbenchPriceList';
import { GithubConnection } from '../../chat/components/GithubConnection';
import { removeDrawerTheme, setDrawerVisualStyle, useDrawerVisualStyle } from '../drawerVisualStyle';

export type WorkbenchTheme = 'light' | 'dark' | 'system';
export type WorkbenchAppearance = { theme: WorkbenchTheme; onThemeChange: (theme: WorkbenchTheme) => void };
export type EnterpriseSettingsAction = { label: string; run: () => void };

const groups = [
  { title: '账户', items: [
    { id: 'license', title: '账户与额度', icon: Wallet, description: '管理登录、授权、积分和使用记录。' },
    { id: 'prices', title: '模型价格表', icon: ReceiptText, description: '每天首次启动时自动更新。当天如需查看最新价格，请手动刷新。' },
  ] },
  { title: '应用', items: [
    { id: 'appearance', title: '外观', icon: Sun, description: '调整工作台的颜色、字号和抽屉布局。' },
    { id: 'shortcuts', title: '快捷键', icon: Keyboard, description: `从桌面快速打开 ${APP_DISPLAY_NAME}、画布、便签和截图工具。` },
    { id: 'workbench-modules', title: '工作区模块', icon: LayoutList, description: '为当前工作区启停、替换和排列模块入口。' },
    { id: 'desktop-pet', title: '桌宠', icon: PawPrint, description: '显示可拖动的桌宠浮窗。' },
    { id: 'network', title: '网络代理与修复', icon: Wifi, description: '检测连接、修复失效代理或设置应用专用代理。' },
    { id: 'system', title: '存储与系统', icon: Database, description: '管理本地数据、应用启动和桌面行为。' },
  ] },
  { title: 'AI', items: [
    { id: 'design-memory', title: '设计记忆', icon: History, description: '查看和管理 Chat 可用的设计记忆。' },
  ] },
  { title: '集成', items: [
    { id: 'github', title: 'GitHub 连接', icon: Github, description: '管理在本机检查和安装公开 GitHub 技能时使用的账号。' },
    { id: 'harness-plugins', title: 'Harness 插件', icon: Puzzle, description: '管理已安装的插件，打开插件提供的设置和授权页面。' },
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
          <button key={id} type="button" aria-pressed={!activeTheme?.pluginId && theme === id} onClick={() => {
            if (activeTheme?.pluginId) setDrawerVisualStyle('');
            onThemeChange(id);
          }}>
            <span className="workbench-theme-sample" data-theme={id} aria-hidden="true"><i /><i /><i /></span>
            <span>{label}</span>
          </button>
        ))}
      </div>
    </div>
    {themes.length > 0 && <div className="workbench-settings__row">
      <div><h4>界面风格</h4><p>选择原生主题或已启用的插件主题。</p></div>
      <div className="workbench-picker-group">
        <RoundedSelect aria-label="界面风格" value={activeId} onChange={setDrawerVisualStyle}
          className="workbench-control workbench-control--outlined workbench-picker workbench-picker--theme" menuClassName="workbench-picker-menu" menuMinWidth={180}
          options={[{ value: '', label: '默认' }, ...themes.map(theme => ({ value: theme.id, label: theme.pluginId ? theme.name + '（插件）' : theme.name }))]} />
        {activeTheme && !activeTheme.pluginId && <button className="workbench-control" type="button" aria-label={`移除主题 ${activeTheme.name}`} onClick={() => removeDrawerTheme(activeTheme.id)}>移除</button>}
      </div>
    </div>}
    </>
  );
}

export function WorkbenchChatStatusPicker() {
  const extensions = useDrawerNativeExtensions(isTauri());
  const selected = useDrawerChatStatusPlugin();
  const options = extensions.flatMap(plugin => plugin.chatStatus ? [{ value: plugin.name, label: plugin.chatStatus.label }] : []);
  return <><ThemeViewPicker extensions={extensions} />{options.length > 0 && <div className="workbench-settings__row">
    <div><h4>聊天等待文案</h4><p>选择聊天等待时显示的文案。</p></div>
    <RoundedSelect aria-label="聊天等待文案" value={options.some(option => option.value === selected) ? selected : ''}
      onChange={setDrawerChatStatusPlugin} className="workbench-control workbench-control--outlined workbench-picker"
      menuClassName="workbench-picker-menu" options={[{ value: '', label: '默认' }, ...options]} />
  </div>}</>;
}

const sections = groups.flatMap(group => group.items);

export function resolveWorkbenchSettingsSection(id: string) {
  return sections.find(item => item.id === id) ?? sections.find(item => item.id === 'appearance')!;
}

export function WorkbenchSettings({ active, onChange, onClose, children, enterpriseAction }: {
  enterpriseAction?: EnterpriseSettingsAction;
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
              {group.title === '账户' && enterpriseAction && (
                <button type="button" aria-haspopup="dialog" onClick={enterpriseAction.run}>
                  <Building2 size={16} aria-hidden="true" />{enterpriseAction.label}
                </button>
              )}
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
          {active.id === 'prices' && <WorkbenchPriceList />}
          {active.id === 'github' && <GithubConnection />}
          {active.id === 'harness-plugins' && <WorkbenchHarnessSettings key={active.id} mode="plugins" />}
          {active.id === 'harness-mcp' && <WorkbenchHarnessSettings key={active.id} mode="mcp" />}
        </div>
      </div>
    </section>
  );
}
