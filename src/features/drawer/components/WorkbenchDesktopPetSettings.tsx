import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { useEffect, useState } from 'react';
import { RoundedSelect } from '../../../components/RoundedSelect';
import { drawerBundlesChanged, readDrawerNativeExtensions, useDrawerNativeExtensions } from '../drawerNativeExtensions';
import { builtinDesktopPet, type DesktopPet, type DesktopPetStatus } from '../desktopPetTypes';

import { personalPetOptions, personalPetsChanged, personalPetPrefix, petSelectionKey, readPersonalPet } from '../personalDesktopPets';
const status = () => invoke<DesktopPetStatus | null>('desktop_pet_status');

export function useDesktopPetPluginLifecycle() {
  useEffect(() => {
    if (!isTauri()) return;
    let alive = true;
    const sweep = async () => {
      const running = await status();
      if (!alive || !running?.provider || running.provider.startsWith(personalPetPrefix)) return;
      const extensions = await readDrawerNativeExtensions();
      if (alive && Array.isArray(extensions) && !extensions.some(row => row.name === running.provider && row.desktopPet)) {
        await invoke('desktop_pet_hide', { expectedProvider: running.provider });
      }
    };
    const onChange = () => void sweep().catch(error => console.warn('检查桌宠插件状态失败', error));
    window.addEventListener(drawerBundlesChanged, onChange);
    return () => {
      alive = false;
      window.removeEventListener(drawerBundlesChanged, onChange);
    };
  }, []);
}

export function WorkbenchDesktopPetSettings() {
  const desktop = isTauri();
  const extensions = useDrawerNativeExtensions(desktop);
  const [selection, setSelection] = useState(() => localStorage.getItem(petSelectionKey) ?? '');
  const [running, setRunning] = useState<DesktopPetStatus | null>(null);
  const [personal, setPersonal] = useState<{ value: string; label: string }[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!desktop) return;
    let live = true;
    const refresh = () => void status().then(value => { if (live) setRunning(value); }).catch(() => {});
    const refreshPersonal = () => {
      void personalPetOptions().then(rows => {
        if (!live) return;
        setPersonal(rows);
        setSelection(localStorage.getItem(petSelectionKey) ?? '');
      }).catch(() => { if (live) setError('读取已创建的桌宠失败'); });
      refresh();
    };
    refreshPersonal();
    window.addEventListener(personalPetsChanged, refreshPersonal);
    const subscription = listen('desktop-pet-hidden', refresh);
    void subscription.then(refresh).catch(refresh);
    return () => {
      live = false;
      window.removeEventListener(personalPetsChanged, refreshPersonal);
      void subscription.then(dispose => dispose()).catch(() => {});
    };
  }, [desktop]);
  const options = [{ value: '', label: builtinDesktopPet.label }, ...personal, ...extensions.flatMap(extension =>
    extension.desktopPet ? [{ value: extension.name, label: extension.desktopPet.label }] : [])];
  const availableSelection = options.some(option => option.value === selection) ? selection : '';
  const show = async () => {
    setBusy(true);
    setError('');
    try {
      const pet = availableSelection.startsWith(personalPetPrefix) ? await readPersonalPet(availableSelection)
        : availableSelection ? await invoke<DesktopPet>('desktop_harness_capability', {
        request: { operation: 'plugin_desktop_pet', name: availableSelection },
      }) : builtinDesktopPet;
      await invoke('desktop_pet_show', { pet });
      setRunning({ provider: pet.provider, label: pet.label });
    } catch (reason) {
      console.warn('打开桌宠失败', reason);
      setError('无法显示桌宠。请确认插件已启用且动画文件可读取。');
    } finally { setBusy(false); }
  };
  const hide = async () => {
    setBusy(true);
    setError('');
    try {
      await invoke('desktop_pet_hide');
      setRunning(null);
    } catch (reason) {
      console.warn('隐藏桌宠失败', reason);
      setError('隐藏桌宠失败，请重试。');
    } finally { setBusy(false); }
  };

  return <>
    <div className="workbench-settings__row">
      <div><h4>桌宠</h4><p>{running ? '桌面正在显示 ' + running.label : '选择桌宠后打开浮窗'}</p></div>
      <div className="workbench-picker-group">
        <RoundedSelect aria-label="选择桌宠" value={availableSelection} options={options}
          onChange={value => { setSelection(value); localStorage.setItem(petSelectionKey, value); }}
          className="workbench-control workbench-control--outlined workbench-picker"
          menuClassName="workbench-picker-menu" />
        <button type="button" className="workbench-control workbench-control--outlined" disabled={!desktop || busy}
          onClick={() => void show()}>{running ? '切换' : '显示'}</button>
        {running && <button type="button" className="workbench-control" disabled={busy} onClick={() => void hide()}>隐藏</button>}
      </div>
    </div>
    {error && <p role="status" className="workbench-settings__row">{error}</p>}
  </>;
}
