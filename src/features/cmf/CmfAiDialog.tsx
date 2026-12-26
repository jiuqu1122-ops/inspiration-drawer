import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { LoaderCircle, RefreshCw, ScanLine, Sparkles, X } from 'lucide-react';
import { useCloudAccount } from '../cloudAccountContext';
import { readChatModelBudget } from '../chat/runtime/chatReasoning';
import { applyAiColors, applyCmfAnnotations, buildCmfAnnotationPrompt, buildRecolorPrompt, parseCmfAnnotations,
  pendingAiColors, readRecolorTargets } from './cmfAiAnnotations';
import { matchPantone, pantoneSections } from './cmfPantone';
import { cmfModelSelection, cmfUsageLabel, prepareCmfVisionImage, type CmfModelSettings } from './cmfAiFlow';
import type { CmfProject, CmfView } from './cmfProject';
import './cmfAiDialog.css';

type Props = CmfModelSettings & {
  project: CmfProject;
  view: CmfView;
  layerId?: string;
  selectedModel: string;
  chooseModel: (model: string) => void;
  close: () => void;
  applied: (result: ReturnType<typeof applyCmfAnnotations> & { recolored?: number }, usage: string) => void;
};

export function CmfAiDialog(props: Props) {
  const { chatAccountKey, account, loading, retryChatAccount } = useCloudAccount();
  const enterprise = account?.enterprise;
  const member = enterprise?.memberships.find(item => item.id === enterprise.selectedMemberId);
  // Changing the payer or the target cancels pending work. Never resubmit it.
  return <AnnotationForm {...props} key={JSON.stringify([chatAccountKey, enterprise?.selectedMemberId, props.view.id])}
    accountKey={chatAccountKey || ''} accountLoading={loading} retry={retryChatAccount}
    payer={member ? member.name + ' · 企业额度' : '个人额度'}/>;
}

function AnnotationForm({ project, view, layerId, selectedModel, chooseModel, close, applied,
  model: configured = '', modelOptions = [], modelOptionsLoading, onRefreshModelOptions,
  accountKey, accountLoading, retry, payer }: Props & {
    accountKey: string; accountLoading: boolean; retry?: () => void; payer: string;
  }) {
  const signedIn = !!accountKey;
  const dialog = useRef<HTMLDialogElement>(null);
  const active = useRef<AbortController | null>(null);
  const [layer, setLayer] = useState(layerId || '');
  const [detailed, setDetailed] = useState(false);
  const [stage, setStage] = useState('');
  const busy = !!stage;
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const [vision, setVision] = useState<{ model: string; revision: number; supported?: boolean }>();
  const { models, model } = cmfModelSelection(modelOptions, configured, selectedModel);
  const checking = !!model && signedIn && (vision?.model !== model || vision.revision !== revision);
  const unsupported = !checking && vision?.model === model && vision.supported === false;
  const layers = (view.overlays || []).filter(item => !item.hidden && item.opacity > 0);
  const source = layer ? layers.find(item => item.id === layer) : view;
  const pending = source ? pendingAiColors(project, view.id, layer || undefined) : [];
  const blocked = !signedIn || !model || !source || unsupported || checking || busy;
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => { active.current?.abort(); element.close(); };
  }, []);
  useLayoutEffect(() => {
    if (active.current) {
      active.current.abort();
      active.current = null;
      setStage('');
      setError('工程内容已更改，本次结果未写入。');
    }
  }, [project]);

  useEffect(() => {
    if (!model || !signedIn) return;
    let current = true;
    // As in chat, only an explicit text-only capability excludes a model.
    void readChatModelBudget('cmf', model, revision > 0)
      .then(info => info.supportsVision, () => undefined)
      .then(supported => { if (current) setVision({ model, revision, supported }); });
    return () => { current = false; };
  }, [model, signedIn, revision]);

  function dismiss() {
    active.current?.abort();
    active.current = null;
    close();
  }
  async function annotate(recolor = false) {
    if (blocked || active.current || !source) return;
    const task = new AbortController();
    active.current = task;
    const { signal } = task;
    setStage('正在读取 Pantone 色卡目录…');
    setError('');
    let usage = '';
    try {
      const [{ requestCmfAi }, imageDataUrl, sections] = await Promise.all([
        import('./cmfAiRequest'), prepareCmfVisionImage(source.image, signal), pantoneSections(signal).catch(() => []),
      ]);
      signal.throwIfAborted();
      if (recolor && !sections.length) throw new Error('未读取到 Pantone 目录，请检查 ColorKit 连接。本次没有调用模型。');
      const prompt = recolor ? buildRecolorPrompt(pending, sections)
        : buildCmfAnnotationPrompt(project, view.id, layer || undefined, detailed, sections);
      setStage(recolor ? '正在为已有部件选卡…' : '正在识别部件并判断色卡…');
      const answer = await requestCmfAi({ accountKey, model, imageDataUrl, prompt, signal });
      signal.throwIfAborted();
      usage = cmfUsageLabel(answer);
      const annotations = recolor ? readRecolorTargets(answer.text, pending) : parseCmfAnnotations(answer.text);
      setStage('正在匹配 Pantone 色号…');
      const matches = await matchPantone(annotations, sections, source.image, signal);
      signal.throwIfAborted();
      const missing = (recolor ? pending.length : annotations.length) - matches.size;
      const status = !sections.length ? 'ColorKit 色卡目录不可用，已保留目测色。'
        : missing ? missing + ' 个色号待确认。' : 'Pantone 色号为近似匹配。';
      if (recolor) {
        if (!matches.size) throw new Error('未确定合适的色卡或色号，已保留原标注。');
        applied({ project: applyAiColors(project, pending, matches), added: 0, recolored: matches.size }, [status, usage].join(' '));
      } else {
        const result = applyCmfAnnotations(project, view.id, annotations, layer || undefined, matches);
        applied(result, [result.added && status, usage].filter(Boolean).join(' '));
      }
    } catch (cause) {
      if (!signal.aborted) setError([cause instanceof Error ? cause.message : '识别没有完成，请重试。', usage].filter(Boolean).join(' '));
    } finally {
      if (active.current === task) { active.current = null; setStage(''); }
    }
  }

  return <dialog className="cmf-ai" ref={dialog} aria-label="AI 自动标注"
    onKeyDown={event => event.stopPropagation()} onCancel={event => { event.preventDefault(); dismiss(); }}>
    <header><h2><Sparkles/>AI 自动标注</h2>
      <button type="button" aria-label={busy ? '停止识别并关闭' : '关闭自动标注'} onClick={dismiss}><X/></button>
    </header>
    <div className="cmf-ai-preview" data-busy={busy}>
      {source && <img src={source.image} alt="待标注图片"/>}
      {busy && <div role="status"><LoaderCircle/>{stage}</div>}
    </div>
    {layers.length > 0 && <label>识别图片
      <select aria-label="识别图片" value={layer} disabled={busy} onChange={e => { setLayer(e.target.value); setError(''); }}>
        <option value="">主图 · {view.name}</option>
        {layers.map((item, i) => <option key={item.id} value={item.id}>叠图 {i+1} · {item.name}</option>)}
      </select>
    </label>}
    <div className="cmf-ai-model">
      <label>对话模型
        <select aria-label="对话模型" disabled={busy || !signedIn || !models.length} value={model}
          onChange={e => { chooseModel(e.target.value); setError(''); }}>
          {models.map(id => <option key={id} value={id}>{id}</option>)}
          {!models.length && <option value="">{modelOptionsLoading ? '正在加载模型…' : '暂无可用模型'}</option>}
        </select>
      </label>
      {onRefreshModelOptions && <button type="button" aria-label="刷新模型" title="刷新模型"
        disabled={!signedIn || busy || modelOptionsLoading} onClick={() => {
          setError(''); setRevision(n => n+1);
          void onRefreshModelOptions().catch(() => setError('刷新失败，请检查网络后重试。'));
        }}><RefreshCw/></button>}
    </div>
    <div className="cmf-ai-detail" role="group" aria-label="识别范围">
      {['主要部件', '尽量细分'].map((label, index) => <button type="button" key={label}
        disabled={busy} aria-pressed={detailed === !!index} onClick={() => setDetailed(!!index)}>{label}</button>)}
    </div>
    <p>{detailed ? '包括按键、接口和装饰件等细节。' : ''}AI 按每个部件的材质和工艺选择 Pantone 系列，ColorKit 匹配近似色号。生产请以实体色卡为准。</p>
    {!!pending.length && <button type="button" className="cmf-ai-recolor" disabled={blocked} onClick={() => void annotate(true)}>
      <Sparkles/>给已有 AI 标注补色号（{pending.length}）<small>按 token 计费</small>
    </button>}
    {!signedIn ? <p role="status">{accountLoading ? '正在读取账号…' : '请先登录并同步对话账号。'}
      {retry && !accountLoading && <button type="button" onClick={retry}>重新同步</button>}</p>
      : unsupported ? <p role="alert">该模型不支持识图，请切换模型。</p>
      : error ? <p role="alert">{error}</p> : null}
    <footer>
      <div>{signedIn && <><b>{payer} · 按 token 计费</b><small>{busy ? '停止后已用的 token 仍可能结算' : '将发送所选图片和部件名称'}</small></>}</div>
      {busy ? <button type="button" onClick={dismiss}>停止识别</button>
        : <button type="button" className="cmf-primary" onClick={() => void annotate()} disabled={blocked}>
          <ScanLine/>{checking ? '检查模型…' : '开始标注'}
        </button>}
    </footer>
  </dialog>;
}
