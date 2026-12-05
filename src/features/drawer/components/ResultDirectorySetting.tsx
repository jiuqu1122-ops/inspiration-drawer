import { invoke, isTauri } from '@tauri-apps/api/core';
import { useEffect, useState } from 'react';
import type { ResultDirectory } from '../../settings/saveResultAs';

export function ResultDirectorySetting() {
  const [location, setLocation] = useState<ResultDirectory>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    if (isTauri()) void invoke<ResultDirectory>('get_result_directory')
      .then(value => { if (live) setLocation(value); })
      .catch(reason => { if (live) setError(String(reason)); });
    return () => { live = false; };
  }, []);
  if (!isTauri()) return null;

  const change = async (command: 'choose_result_directory' | 'reset_result_directory') => {
    setBusy(true);
    setError('');
    try { setLocation(await invoke<ResultDirectory>(command)); }
    catch (reason) { setError(String(reason)); }
    finally { setBusy(false); }
  };

  return <div className="workbench-settings__row">
    <div className="min-w-0"><h4>生成结果保存目录</h4>
      <p className="break-all" title={location?.directory}>{location?.directory}</p>
      <p>更换后，新生成的文件按类型保存到此目录。</p>
      {error && <p role="alert">{error}</p>}
    </div>
    <div className="workbench-picker-group">
      <button type="button" className="workbench-control" disabled={busy}
        onClick={() => void change('choose_result_directory')}>选择文件夹</button>
      {location?.customized && <button type="button" className="workbench-control" disabled={busy}
        onClick={() => void change('reset_result_directory')}>恢复默认</button>}
    </div>
  </div>;
}
