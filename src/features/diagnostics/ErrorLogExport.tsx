import { invoke } from '@tauri-apps/api/core';
import { Download } from 'lucide-react';
import { useRef, useState } from 'react';

type Receipt = { count: number; partial: boolean };
const privacy = '仅保存到本机，包含最近 7 天的错误时间、错误码、工具名称和版本信息，不含聊天正文、附件或密钥。';

export async function saveErrorLog() {
  try {
    const receipt = await invoke<Receipt | null>('export_error_log');
    if (!receipt) return '';
    if (receipt.partial) return '已导出 ' + receipt.count + ' 条，部分日志无法读取。';
    return receipt.count ? '已导出 ' + receipt.count + ' 条错误记录。' : '已保存诊断信息，最近 7 天暂无错误记录。';
  } catch {
    return '导出失败，请选择可写位置并使用 .json 文件名。';
  }
}

export function ErrorLogExport({ compact = false }: { compact?: boolean }) {
  const saving = useRef(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  async function handleExport() {
    if (saving.current) return;
    saving.current = true;
    setBusy(true);
    setNotice('');
    try {
      setNotice(await saveErrorLog());
    } finally {
      saving.current = false;
      setBusy(false);
    }
  }
  const button = <button type="button" title={privacy} disabled={busy} onClick={handleExport}>
    {compact && <Download size={12} aria-hidden="true" />}{busy ? '正在导出…' : '导出错误日志'}
  </button>;
  if (compact) return <>{button}{notice && <span role="status">{notice}</span>}</>;
  return <div className="workbench-settings__row">
    <div>
      <h4>错误日志</h4>
      <p>{privacy}</p>
      {notice && <p role="status">{notice}</p>}
    </div>
    <div className="workbench-settings__choices">{button}</div>
  </div>;
}
