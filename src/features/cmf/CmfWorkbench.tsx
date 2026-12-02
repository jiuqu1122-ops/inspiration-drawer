import { confirm } from '../../app/components/AppConfirmation';
import { invoke } from '@tauri-apps/api/core';
import { Check, ChevronDown, Copy, Download, Files, FolderOpen, ImagePlus, Layers, Minus, MousePointer2, Plus, Save, ScanLine, SwatchBook, Trash2, Undo2, Upload } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ChangeEvent, type MouseEvent } from 'react';
import { RoundedSelect } from '../../components/RoundedSelect';
import { buildCmfCsv, buildCmfSheet, saveCmfFile } from './cmfExport';
import { applyCmfBom, cmfBomLabels, cmfColor, inferCmfBomMapping, newCmfProject, parseCmfCsv, readCmfProject,
  type CmfBomField, type CmfBomMapping, type CmfMark, type CmfMaterial, type CmfPart, type CmfPoint, type CmfProject, type CmfView } from './cmfProject';
import { maskFromIdImage, readCmfImage } from './cmfRaster';
import { CmfSheetPreview } from './CmfSheetPreview';
import { CmfMaterialLibrary } from './CmfMaterialLibrary';
import { CmfReferencePanel } from './CmfReferencePanel';
import { exportDocumentPage, frontMatterView, summaryRows } from './cmfFrontMatter';
import { CmfSheetControls } from './CmfSheetControls';
import { useCmfSegmentation } from './useCmfSegmentation';
import { getAssetById } from '../../services/assetsApi';
import { DRAWER_ITEM_DRAG_TYPE } from '../dragData';
import { CHAT_ATTACHMENT_DROP, CHAT_ATTACHMENT_HOVER, drawerAttachmentSource, type ChatAttachmentDrop } from '../chat/attachments/chatLocalFileAttachments';
import './cmf.css';

type Props = { selectedImage?: string; onProjectChange?: (project: CmfProject | null) => void; onOpenMcpSettings?: () => void };
const fields = Object.keys(cmfBomLabels) as CmfBomField[];
const maxProjectBytes = 192 * 1024 ** 2;
const modeOptions = [
  { value: 'pin', label: '标注点', icon: MousePointer2 },
  { value: 'id', label: 'ID 色图', icon: Layers },
  { value: 'sam', label: '本地分割', icon: ScanLine },
] as const;
type Mode = typeof modeOptions[number]['value'];

export function CmfWorkbench({ selectedImage, onProjectChange, onOpenMcpSettings }: Props) {
  const workbench = useRef<HTMLElement>(null);
  useEffect(() => {
    const dismiss = (event: PointerEvent) => {
      workbench.current?.querySelectorAll<HTMLDetailsElement>('details[data-cmf-popover][open]').forEach(menu => {
        if (event.target instanceof Node && !menu.contains(event.target)) menu.open = false;
      });
    };
    const owner = workbench.current?.ownerDocument;
    owner?.addEventListener('pointerdown', dismiss, true);
    return () => owner?.removeEventListener('pointerdown', dismiss, true);
  }, []);
  const [project, setProject] = useState(newCmfProject);
  useEffect(() => { onProjectChange?.(project); }, [onProjectChange, project]);
  useEffect(() => () => onProjectChange?.(null), [onProjectChange]);
  const [partId, setPartId] = useState('');
  const [viewId, setViewId] = useState('');
  const [mode, setMode] = useState<Mode>('pin');
  const [documentPage, setDocumentPage] = useState<'cover' | number>();
  const [library, setLibrary] = useState(false);
  const [showReference, setShowReference] = useState(false);
  const referenceButton = useRef<HTMLButtonElement>(null);
  const [renaming, setRenaming] = useState('');
  const [include, setInclude] = useState(true);
  const [segmentationDraft, setSegmentationDraft] = useState<{ part: CmfPart; mark: CmfMark }>();
  const [busy, setBusy] = useState('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [bom, setBom] = useState<{ rows: string[][]; mapping: CmfBomMapping }>();
  const opening = useRef<HTMLInputElement>(null), images = useRef<HTMLInputElement>(null);
  const bomInput = useRef<HTMLInputElement>(null), idInput = useRef<HTMLInputElement>(null);
  const replacement=useRef<HTMLInputElement>(null);
  const running = useRef(false);
  const editor = useRef<HTMLElement>(null);
  const [dragging, setDragging] = useState(false);
  const view = project.views.find(item => item.id === viewId);
  const document = useMemo(() => {
    if(documentPage===undefined)return;
    try {return {view:frontMatterView(project,documentPage)};} catch(e){return {error:String(e)};}
  },[project,documentPage]);
  const segment = useCmfSegmentation(view, mode === 'sam' && documentPage === undefined);
  const draft = mode === 'sam' && documentPage === undefined ? segmentationDraft : undefined;
  const shownProject = draft ? { ...project, parts: [...project.parts, draft.part] } : project;
  const shownView = view && draft ? { ...view, marks: [...view.marks, draft.mark] } : view;
  const shownPartId = draft?.part.id ?? partId;
  const part = project.parts.find(item => item.id === partId);
  const material = project.materials.find(item => item.id === part?.materialId);
  const mark = view?.marks.find(item => item.partId === partId);
  const linked = material ? project.parts.filter(item => item.materialId === material.id).length : 0;

  function resetSegmentation() {
    segment.reset();
    setSegmentationDraft(undefined);
    setInclude(true);
    setError('');
  }

  function chooseMode(next: Mode) {
    if (mode === next) return;
    resetSegmentation();
    setNotice('');
    setMode(next);
  }

  async function run(label: string, action: () => Promise<void>) {
    if (running.current) return;
    running.current = true;
    setBusy(label); setError(''); setNotice('');
    try { await action(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { running.current = false; setBusy(''); }
  }

  function pickFile(event: ChangeEvent<HTMLInputElement>, label: string, action: (file: File) => Promise<void>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (file) void run(label, () => action(file));
  }

  async function addViews(inputs: Array<{ name: string; source: Blob | string }>) {
    if (!inputs.length) return;
    if (project.views.length + inputs.length > 20) throw new Error('最多可添加 20 个视图。');
    const views: CmfView[] = [];
    for (const { name, source } of inputs) {
      let file: Blob;
      if (typeof source === 'string') {
        const local = /^(?:[a-z]:[\\/]|\\\\)/i.test(source);
        const url = local ? await invoke<string>('read_local_image_data_url', { path: source }) : source;
        if (!/^(?:https?:\/\/|data:image\/)/i.test(url)) throw new Error('无法读取素材原图。');
        const response = await fetch(url);
        if (!response.ok) throw new Error('无法读取素材原图。');
        file = await response.blob();
      } else file = source;
      views.push({ id: crypto.randomUUID(), name: name.replace(/\.[^.]+$/, ''), ...await readCmfImage(file), marks: [] });
    }
    setProject(current => ({ ...current, views: [...current.views, ...views] }));
    setDocumentPage(undefined); setViewId(views[views.length - 1].id); resetSegmentation(); setMode('pin');
  }

  async function addDrawerView(id: string) {
    const asset = await getAssetById(id);
    if (!asset || asset.isDirectory || !['image', 'file'].includes(asset.type)) throw new Error('请拖入图片素材。');
    await addViews([{ source: drawerAttachmentSource(asset), name: asset.name || '产品图' }]);
  }

  useEffect(() => {
    const target = editor.current;
    if (!target) return;
    const hover = (event: Event) => setDragging(Boolean((event as CustomEvent).detail));
    const drop = (event: Event) => {
      const { paths, imageUrls = [], drawerItemId } = (event as CustomEvent<ChatAttachmentDrop>).detail;
      event.preventDefault();
      setDragging(false);
      void run('读取产品图…', () => {
        if (drawerItemId) return addDrawerView(drawerItemId);
        return addViews([...new Set([...paths, ...imageUrls])].map(source => ({
          source, name: source.startsWith('data:') ? '产品图' : source.split(/[\\/]/).pop()?.split('?')[0] || '产品图',
        })));
      });
    };
    target.addEventListener(CHAT_ATTACHMENT_DROP, drop);
    target.addEventListener(CHAT_ATTACHMENT_HOVER, hover);
    return () => { target.removeEventListener(CHAT_ATTACHMENT_DROP, drop); target.removeEventListener(CHAT_ATTACHMENT_HOVER, hover); };
  });

  async function addSelectedImage() {
    if (!selectedImage) return;
    const response = await fetch(selectedImage);
    if (!response.ok) throw new Error('无法读取所选图片，请通过文件添加。');
    await addViews([{ source: await response.blob(), name: '所选产品图' }]);
  }

  function changeView(transform: (value: CmfView) => CmfView) {
    setProject(current => ({ ...current, views: current.views.map(item => item.id === viewId ? transform(item) : item) }));
  }

  function placeMark(point: CmfPoint, mask?: string, newIfMarked = false) {
    const creating = !part || Boolean(newIfMarked && mark);
    const next = creating ? makePart() : undefined;
    if (creating && !next) return;
    const target = next?.id ?? partId;
    setProject(current => ({
      ...current,
      parts: next ? [...current.parts, next] : current.parts,
      views: current.views.map(item => item.id === viewId
        ? { ...item, marks: [...item.marks.filter(entry => entry.partId !== target), { ...item.marks.find(entry => entry.partId === target), partId: target, point, mask }] } : item),
    }));
    setPartId(target);
  }

  function selectPart(id: string) {
    if (id === draft?.part.id) return;
    if (draft || id !== partId) resetSegmentation();
    setPartId(id);
  }
  function setPartMaterial(id: string | null) {
    setProject(current => ({ ...current, parts: current.parts.map(item => item.id === partId ? { ...item, materialId: id } : item) }));
  }
  function createMaterial(copy?: CmfMaterial) {
    const next: CmfMaterial = copy
      ? { ...copy, id: crypto.randomUUID(), name: copy.name.slice(0, 237) + ' 副本' }
      : { id: crypto.randomUUID(), name: '新材质', color: '#888e97', material: '', finish: '' };
    setProject(current => ({ ...current, materials: [...current.materials, next],
      parts: current.parts.map(item => item.id === partId ? { ...item, materialId: next.id } : item) }));
  }
  function updateMaterial(field: 'hex' | 'name' | 'color' | 'material' | 'finish', value: string) {
    const newId = crypto.randomUUID();
    setProject(current => {
      const selected = current.parts.find(item => item.id === partId);
      if (!selected) return current;
      if (selected.materialId) return { ...current, materials: current.materials.map(item =>
        item.id === selected.materialId ? { ...item, [field]: value } : item) };
      const spec = { id: newId, name: selected.name || '新材质', color: '', material: '', finish: '', [field]: value };
      return { ...current, materials: [...current.materials, spec],
        parts: current.parts.map(item => item.id === partId ? { ...item, materialId: newId } : item) };
    });
  }
  function renamePart(id: string, name: string) {
    setProject(p=>({...p,parts:p.parts.map(item=>item.id===id?{...item,name}:item)}));
  }
  function applySample(sample:CmfMaterial) {
    setProject(p=>{
      const same = p.materials.find(m=>m.name===sample.name && m.color===sample.color && m.hex===sample.hex && m.material===sample.material && m.finish===sample.finish);
      const m = same ?? {id:crypto.randomUUID(),name:sample.name,color:sample.color,hex:sample.hex,material:sample.material,finish:sample.finish};
      return {...p,materials:same?p.materials:[...p.materials,m],parts:p.parts.map(item=>item.id===partId?{...item,materialId:m.id}:item)};
    });
  }
  function makePart(): CmfPart | undefined {
    if (project.parts.length >= 1_000) {
      setError('每个 CMF 工程最多保存 1000 个部件。');
      return;
    }
    let index = project.parts.length + 1;
    const taken = new Set(project.parts.map(item => item.code));
    while (taken.has(`P-${index}`)) index++;
    return { id: crypto.randomUUID(), code: `P-${index}`, name: '新部件', materialId: null };
  }

  function addPart() {
    const next = makePart();
    if (!next) return;
    setProject(current => ({ ...current, parts: [...current.parts, next] }));
    selectPart(next.id);
  }

  function pointImage(event: MouseEvent<HTMLButtonElement>) {
    if (!view || running.current) return;
    if (!event.detail) { setError('请使用指针在产品图上定位部件。'); return; }
    const rect = event.currentTarget.getBoundingClientRect();
    const clamp = (value: number) => Math.max(0, Math.min(1, value));
    const point = { x: clamp((event.clientX - rect.left) / rect.width), y: clamp((event.clientY - rect.top) / rect.height) };
    setError('');
    if (mode === 'pin') { placeMark(point, undefined, true); return; }
    if (mode === 'id') {
      void run('正在读取 ID 色区…', async () => placeMark(point, await maskFromIdImage(view, point)));
      return;
    }
    if (segment.model === 'missing' || segment.model === 'checking') return;
    const positive = include && !event.shiftKey;
    if (!positive && !segment.points.length) { setError('先点选部件内侧，再添加排除点。'); return; }
    if (segment.points.length >= 32) { setError('已添加 32 个提示点，请撤回或重新点选。'); return; }
    if (!segment.points.length) {
      const next = makePart();
      if (!next) return;
      setSegmentationDraft({ part: next, mark: { partId: next.id, point } });
      setLibrary(false);
    }
    segment.setPoints(current => [...current, { ...point, include: positive }]);
  }

  const saving = Boolean(busy);
  return <section ref={workbench} className="cmf-workbench" aria-label="CMF 工作台" onKeyDown={event => {
    if (event.key !== 'Escape') return;
    const openMenus = event.currentTarget.querySelectorAll<HTMLDetailsElement>('details[data-cmf-popover][open]');
    if (openMenus.length) {
      openMenus.forEach(menu => { menu.open = false; });
      (openMenus[0].querySelector('summary') as HTMLElement | null)?.focus();
      event.stopPropagation();
    } else if (mode === 'sam') {
      event.stopPropagation();
      chooseMode('pin');
    }
  }}>
    <header className="cmf-header">
      <div className="cmf-document"><h2>CMF</h2><input aria-label="工程名称" maxLength={120} value={project.name} disabled={saving}
        onChange={event => setProject({ ...project, name: event.target.value })} /></div>
      <div className="cmf-actions">
        <button ref={referenceButton} type="button" aria-expanded={showReference} onClick={() => setShowReference(value => !value)}><SwatchBook />色卡与知识库</button>
        <button type="button" disabled={saving} onClick={() => opening.current?.click()}><FolderOpen />打开工程</button>
        <button type="button" disabled={saving} onClick={() => images.current?.click()}><ImagePlus />添加产品图</button>
        {view && selectedImage && <button type="button" disabled={saving} onClick={() => void run('读取所选图片…', addSelectedImage)}>使用当前选图</button>}
        <button type="button" disabled={saving} onClick={() => bomInput.current?.click()}><Upload />导入 BOM</button>
        <button type="button" disabled={saving || (!project.parts.length && !project.views.length)} onClick={() => void run('保存工程…', async () => {
          const data = new TextEncoder().encode(JSON.stringify(project));
          if (data.length > maxProjectBytes) throw new Error('工程大于 192 MB，请拆成多个工程。');
          if (await saveCmfFile(project.name || '未命名 CMF', 'drawercmf', data)) setNotice('CMF 工程已保存。');
        })}><Save />保存工程</button>
        <details className="cmf-export" data-cmf-popover>
          <summary><Download size={15} />导出</summary>
          <div className="cmf-export-menu">
            {(['png', 'psd', 'csv'] as const).map(format => <button key={format} type="button"
              disabled={saving || (format === 'csv' ? !project.parts.length : !view)} onClick={event => {
                const menu = event.currentTarget.closest('details');
                if (menu) menu.open = false;
                void run(`正在导出 ${format.toUpperCase()}…`, async () => {
                  const doc = document?.view;
                  if(document?.error) throw new Error(document.error);
                  const file = format === 'csv' ? buildCmfCsv(project) : doc ? await exportDocumentPage(doc,format,project.layout?.dpi ?? 300) : view && await buildCmfSheet(project, view, format);
                  const name = format === 'csv' ? `${project.name} - 汇总` : `${project.name} - ${doc?.name ?? view?.name}`;
                  if (file && await saveCmfFile(name, format, file)) setNotice(`${format.toUpperCase()} 已导出。`);
                });
              }}>{format === 'csv' ? '部件汇总 CSV' : format === 'psd' ? '可编辑 PSD' : '标注图 PNG'}</button>)}
          </div>
        </details>
      </div>
    </header>
    {showReference && <CmfReferencePanel
      onClose={() => { setShowReference(false); referenceButton.current?.focus(); }}
      onOpenMcpSettings={onOpenMcpSettings ? () => { setShowReference(false); onOpenMcpSettings(); } : undefined}
      targets={project.parts} targetId={partId} targetHex={material ? cmfColor(material.hex ?? material.color) : undefined}
      canApply={Boolean(part && !draft && !saving)} onTarget={selectPart} onAddTarget={addPart}
      onApply={(hex, color) => {
        if (!part || draft || saving) return;
        applySample({ id: '', name: material?.name || part.name, color, hex, material: material?.material || '', finish: material?.finish || '' });
        setNotice(`已应用 ${color}。`);
      }} />}
    <input hidden ref={opening} type="file" accept=".drawercmf" onChange={event => pickFile(event, '读取工程…', async file => {
      if (file.size > maxProjectBytes) throw new Error('工程文件大于 192 MB。');
      const restored = readCmfProject(await file.text());
      restored.views = restored.views.map(item => ({ ...item, id: crypto.randomUUID() }));
      setDocumentPage(undefined); setProject(restored); setViewId(restored.views[0]?.id ?? ''); selectPart(restored.parts[0]?.id ?? ''); setMode('pin'); setBom(undefined);
    })} />
    <input hidden ref={images} type="file" multiple accept="image/png,image/jpeg,image/webp" onChange={event=>{
      const files=Array.from(event.target.files??[]); event.target.value='';
      if (files.length) void run('读取产品图…', () => addViews(files.map(file => ({ source: file, name: file.name }))));
    }}/> 
    <input hidden ref={replacement} type="file" accept="image/png,image/jpeg,image/webp" onChange={event=>pickFile(event,'替换图片…',async file=>{
      const image=await readCmfImage(file);
      changeView(v=>({...v,...image,idImage:undefined,marks:v.marks.map(m=>({...m,mask:undefined}))}));
      resetSegmentation();setMode('pin');
    })}/>
    <input hidden ref={idInput} type="file" accept="image/png" onChange={event => pickFile(event, '读取 ID 色图…', async file => {
      if (file.type !== 'image/png') throw new Error('请使用无损 PNG 色图。');
      const image = await readCmfImage(file);
      if (!view || image.width !== view.width || image.height !== view.height) throw new Error('色图必须和当前产品图尺寸一致，并采用同一视角。');
      changeView(item => ({ ...item, idImage: image.image })); chooseMode('id'); setNotice('ID 色图已导入。点选图片上的色区即可生成蒙版。');
    })} />
    <input hidden ref={bomInput} type="file" accept=".xlsx,.csv,.tsv" onChange={event => pickFile(event, '读取 BOM…', async file => {
      if (file.size > 8 * 1024 ** 2) throw new Error('BOM 文件最大为 8 MB。');
      const rows = /\.xlsx$/i.test(file.name)
        ? await invoke<string[][]>('cmf_read_bom', await file.arrayBuffer()) : parseCmfCsv(await file.text());
      if (rows.length < 2 || rows.length > 1_001 || rows[0].length > 100) throw new Error('BOM 需要表头和 1 至 1000 条部件。');
      setBom({ rows, mapping: inferCmfBomMapping(rows[0]) });
    })} />
    {(error || notice || busy) && <p className="cmf-message" role={error ? 'alert' : 'status'}>{error || busy || notice}</p>}
    {bom && <section className="cmf-bom">
      <h3>确认 BOM 列</h3>
      <div className="cmf-actions">{fields.map(field => <label key={field}>{cmfBomLabels[field]}<select value={bom.mapping[field]}
        onChange={event => setBom({ ...bom, mapping: { ...bom.mapping, [field]: Number(event.target.value) } })}>
        <option value={-1}>不导入</option>{bom.rows[0].map((header, index) => <option key={index} value={index}>{header || `第 ${index + 1} 列`}</option>)}
      </select></label>)}</div>
      <div className="cmf-actions"><button type="button" disabled={saving} onClick={() => void run('写入部件…', async () => {
        const next = applyCmfBom(project, bom.rows.slice(1), bom.mapping);
        setProject(next); selectPart(partId || next.parts[0]?.id || ''); setBom(undefined); setNotice(`工程包含 ${next.parts.length} 个部件。`);
      })}>导入部件</button><button type="button" onClick={() => setBom(undefined)}>取消</button></div>
    </section>}
    <div className="cmf-content">
      <aside className="cmf-parts" data-library={library}><div className="cmf-pane-tabs"><button aria-pressed={!library} onClick={()=>setLibrary(false)}>部件</button><button aria-pressed={library} onClick={()=>setLibrary(true)}>材质库</button></div>
        {library ? <CmfMaterialLibrary current={material} canApply={!!part && !draft && !saving} apply={applySample}/> : <>
        <div className="cmf-panel-title"><div className="cmf-pane-heading"><h3>部件列表</h3><output>{shownProject.parts.length}</output></div>
          <button type="button" title="添加部件" aria-label="添加部件" disabled={saving} onClick={addPart}><Plus /></button></div>
        <ul>{shownProject.parts.map(item => <li key={item.id}>{renaming===item.id ? <input autoFocus aria-label="重命名部件" defaultValue={item.name} maxLength={240} onFocus={e=>e.target.select()} onKeyDown={e=>{if(e.key==="Enter" && !e.nativeEvent.isComposing)e.currentTarget.blur();if(e.key==="Escape"){e.currentTarget.value=item.name;e.currentTarget.blur();}}} onBlur={e=>{renamePart(item.id,e.target.value.trim() || item.name);setRenaming("");}}/> : <button title="双击或按 F2 重命名" onDoubleClick={()=>{if (item.id !== draft?.part.id) setRenaming(item.id);}} onKeyDown={e=>{if(e.key==="F2" && item.id !== draft?.part.id){e.preventDefault();setRenaming(item.id);}}} type="button" disabled={saving} aria-pressed={item.id === shownPartId}
          onClick={() => selectPart(item.id)}><strong>{item.code}</strong><span>{item.name}</span>
          {shownView && <i data-marked={shownView.marks.some(entry => entry.partId === item.id)} aria-hidden="true" />}</button>}</li>)}</ul></>}
      </aside>
      <main className="cmf-editor" ref={editor} data-asset-drop-target="" data-dragging={dragging || undefined}
        onDragOver={event => {
          if (!event.dataTransfer.types.some(type => type === 'Files' || type === DRAWER_ITEM_DRAG_TYPE)) return;
          event.preventDefault(); event.dataTransfer.dropEffect = 'copy'; setDragging(true);
        }}
        onDragLeave={event => { if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDragging(false); }}
        onDrop={event => {
          const id = event.dataTransfer.getData(DRAWER_ITEM_DRAG_TYPE);
          const files = Array.from(event.dataTransfer.files);
          setDragging(false);
          if (!id && !files.length) return;
          event.preventDefault(); event.stopPropagation();
          void run('读取产品图…', () => id ? addDrawerView(id)
            : addViews(files.map(file => ({ source: file, name: file.name }))));
        }}>
        {view ? <>
          <div className="cmf-editor-tools">
            <div className="cmf-views" aria-label="产品视图">{project.cover && <button aria-pressed={documentPage==="cover"} onClick={()=>{resetSegmentation();setDocumentPage("cover");}}>封面</button>}{project.views.map((item, index) => <button type="button" key={item.id} disabled={saving}
              title={item.name} aria-pressed={documentPage===undefined && item.id === viewId} onClick={() => {
                setDocumentPage(undefined);
                if (item.id === viewId) return;
                setViewId(item.id); resetSegmentation(); setMode('pin');
              }}><span>{String(index + 1).padStart(2, '0')}</span><span>{item.name}</span></button>)}{project.summary && Array.from({length:Math.max(1,Math.ceil(project.parts.length/summaryRows))},(_,i)=><button key={'summary'+i} aria-pressed={documentPage===i} onClick={()=>{resetSegmentation();setDocumentPage(i);}}>汇总 {i+1}</button>)}</div>
            <div className="cmf-actions cmf-controls" onClick={e=>{
              if((e.target as HTMLElement).closest('.cmf-page-actions button')) {
                const details=(e.target as HTMLElement).closest('details'); if(details) details.open=false;
              }
            }}><div className="cmf-tool-group" role="group" aria-label="图纸设置">
              <details className="cmf-sheet-menu" data-cmf-popover name="cmf-sheet-menu"><summary><Files />页面<ChevronDown className="cmf-menu-chevron" /></summary><div className="cmf-popup cmf-page-actions">
                <button onClick={()=>{resetSegmentation();setProject(p=>({...p,cover:!p.cover}));setDocumentPage(project.cover?undefined:'cover');}}>{project.cover?'移除封面':'添加封面'}</button>
                <button onClick={()=>{resetSegmentation();setProject(p=>({...p,summary:!p.summary}));setDocumentPage(project.summary?undefined:0);}}>{project.summary?'移除汇总页':'添加汇总页'}</button>
                <button onClick={()=>images.current?.click()}>添加产品图</button>
                {documentPage===undefined && <><button onClick={()=>replacement.current?.click()}>替换当前图片</button>
                {[-1,1].map(d=><button key={d} disabled={!project.views[project.views.indexOf(view)+d]} onClick={()=>setProject(p=>{const v=[...p.views];const i=v.findIndex(x=>x.id===view.id);if(!v[i+d])return p;[v[i],v[i+d]]=[v[i+d],v[i]];return {...p,views:v};})}>{d<0?'前移一页':'后移一页'}</button>)}
                <button onClick={async ()=>{if(!await confirm('移除当前产品视图及其标注？'))return;const rest=project.views.filter(v=>v.id!==view.id);setProject(p=>({...p,views:rest}));setViewId(rest[0]?.id??'');resetSegmentation();}}>移除当前视图</button></>}
              </div></details>
              {documentPage === undefined && <CmfSheetControls project={project} view={view} partId={shownPartId} setProject={setProject}/>}
              </div>
              {documentPage===undefined && <>
              <div className="cmf-segmented" role="group" aria-label="标注方式">{modeOptions.map(({value, label, icon: Icon}) => <button type="button" key={value}
                disabled={saving} aria-pressed={mode === value} onClick={() => chooseMode(value)}><Icon aria-hidden="true" />{label}</button>)}</div>
              {mode === 'id' && <button type="button" disabled={saving} onClick={() => idInput.current?.click()}><Layers />{view.idImage ? '替换 ID 色图' : '导入 ID 色图'}</button>}</>}
            </div>
          </div>
          {documentPage!==undefined ? <div className="cmf-document-page">{document?.view ? <img alt={document.view.name} src={document.view.image}/> : <p role="alert">{document?.error}</p>}</div> : <CmfSheetPreview key={view.id} project={shownProject} view={shownView ?? view} partId={shownPartId} selectPart={selectPart}
            moveAnchor={(id, point) => changeView(item => ({ ...item, marks: item.marks.map(entry => entry.partId === id ? { ...entry, point } : entry) }))}
            moveCard={(id, cardPosition) => {
              if (draft?.part.id === id) {
                setSegmentationDraft({ ...draft, mark: { ...draft.mark, cardPosition } });
                return;
              }
              changeView(item => ({ ...item, marks: item.marks.map(entry => entry.partId === id ? { ...entry, cardPosition } : entry) }));
            }}
            pointImage={pointImage} mode={mode}
            points={mode === 'sam' ? segment.points : []}
            mask={mode === 'sam' ? segment.displayMask ?? (segment.points.length ? undefined : mark?.mask) : mode === 'id' ? mark?.mask : undefined}
            disabled={saving} imageDisabled={saving || (mode === 'id' && !view.idImage) || (mode === 'sam' && segment.model === 'missing')} />}
          {documentPage===undefined && mode === 'sam' && <div className="cmf-segment-panel">
            <p className="cmf-mode-hint" role="status">{segment.error || (segment.model === 'missing'
              ? '首次使用需下载 MobileSAM，分割在本机完成。'
              : segment.model !== 'ready' ? '正在加载本地模型…'
              : segment.processing ? '正在更新预览，可以继续点选。'
              : '点击保留区域，按住 Shift 点击排除区域。')}</p>
            <div className="cmf-actions">
              {segment.model === 'missing' ? <button type="button" disabled={saving} onClick={() => void segment.load(true)}><ScanLine />下载模型（约 45 MB）</button> : <>
                <div className="cmf-segmented" aria-label="分割点类型">
                  <button type="button" disabled={saving} aria-pressed={include} onClick={() => setInclude(true)}><Plus />保留</button>
                  <button type="button" disabled={saving || !segment.points.length} aria-pressed={!include} onClick={() => setInclude(false)}><Minus />排除</button>
                </div>
                {segment.points.length > 0 && <button type="button" disabled={saving} onClick={() => {
                  setError(''); setInclude(true);
                  if (segment.points.length === 1) resetSegmentation();
                  else segment.setPoints(current => current.slice(0, -1));
                }}><Undo2 />撤回</button>}
              </>}
              <button type="button" onClick={() => chooseMode('pin')}>取消</button>
              <button className="cmf-primary" type="button" disabled={saving || !draft || !segment.confirmedMask} onClick={() => {
                const mask = segment.confirmedMask;
                if (!draft || !mask) return;
                setProject(current => ({
                  ...current,
                  parts: [...current.parts, draft.part],
                  views: current.views.map(item => item.id === view.id
                    ? { ...item, marks: [...item.marks, { ...draft.mark, mask }] } : item),
                }));
                setPartId(draft.part.id);
                chooseMode('pin');
              }}><Check />应用蒙版</button>
            </div>
          </div>}
        </> : <div className="cmf-empty"><ImagePlus size={28} /><h3>添加产品图</h3><p>从文件夹或软件抽屉拖入产品图，点选图片开始标注。</p>
          <div className="cmf-actions"><button type="button" disabled={saving} onClick={() => images.current?.click()}>选择图片</button>
            {selectedImage && <button type="button" disabled={saving} onClick={() => void run('读取所选图片…', addSelectedImage)}>使用当前选图</button>}</div>
        </div>}
      </main>
      <aside className="cmf-inspector">
        <div className="cmf-inspector-heading">
          <h3>{documentPage === undefined ? '部件属性' : '页面属性'}</h3>
          {documentPage === undefined && (draft || part) && <span className="cmf-part-code">{draft?.part.code ?? part?.code}</span>}
        </div>
        {documentPage!==undefined ? <><h2>{document?.view?.name}</h2><p>{document?.view?.width} × {document?.view?.height} px</p></> : draft ? <>
          <label>部件名称<input value={draft.part.name} maxLength={240} disabled={saving}
            onChange={event => setSegmentationDraft({ ...draft, part: { ...draft.part, name: event.target.value } })} /></label>
          <p>应用蒙版后可编辑材质和 CMF 规格。</p>
        </> : part ? <>
          <label>部件名称<input value={part.name} maxLength={240} disabled={saving} onChange={event => {
            const value = event.target.value;
            setProject(current => ({ ...current, parts: current.parts.map(item => item.id === partId ? { ...item, name: value } : item) }));
          }} /></label>
          <div className="cmf-material">
            <div className="cmf-material-preview"><h3>材质</h3>{linked > 1 && <p>{linked} 个部件共用</p>}</div>
            <div className="cmf-material-link">
              <RoundedSelect aria-label="工程材质" value={part.materialId || ''} disabled={saving}
                options={[{ value: '', label: '未关联材质' }, ...project.materials.map(item => ({ value: item.id, label: item.name }))]}
                onChange={value => setPartMaterial(value || null)} className="workbench-control cmf-material-picker"
                menuClassName="cmf-material-menu" />
              <button type="button" aria-label="从材质库选择" title="从材质库选择" onClick={() => setLibrary(true)}><SwatchBook /></button>
              <button type="button" aria-label="新建材质" title="新建材质" disabled={saving} onClick={() => createMaterial()}><Plus /></button>
              {material && <button type="button" aria-label="复制为独立材质" title="复制为独立材质" disabled={saving} onClick={() => createMaterial(material)}><Copy /></button>}
            </div>
            {(['color', 'material', 'finish'] as const).map((field, index) => <div key={field} className="cmf-field">
              <label htmlFor={`cmf-spec-${field}`}>{field === 'finish' ? '表面处理' : field === 'material' ? '基材' : cmfBomLabels[field]}</label>
              <div className="cmf-field-value">
                {field === 'color' && <input type="color" aria-label="选择色值" disabled={saving} value={cmfColor(material?.hex ?? material?.color)}
                  onChange={event => updateMaterial('hex', event.target.value)} />}
                <input id={`cmf-spec-${field}`} disabled={saving} maxLength={240} value={material?.[field] ?? ''}
                  placeholder={['色名', '例如 PC + ABS', '例如 喷砂、细磨砂'][index]} onChange={event => updateMaterial(field, event.target.value)} />
                {field==='color' && <input key={material?.hex ?? material?.color} className="cmf-hex" aria-label="十六进制色值" maxLength={7} defaultValue={cmfColor(material?.hex ?? material?.color)} onBlur={e=>{const v=e.target.value.trim();if(/^#[a-f0-9]{6}$/i.test(v)) updateMaterial("hex",v);else e.target.value=cmfColor(material?.hex ?? material?.color);}}/>}
              </div>
            </div>)}
            {material && <label>材质名称<input disabled={saving} maxLength={240} value={material.name}
              onChange={event => updateMaterial('name', event.target.value)} /></label>}
          </div>
          <label>备注<textarea rows={3} maxLength={2000} placeholder="色号、纹理编号等" value={part.note ?? ""} onChange={e=>{const note=e.target.value;setProject(p=>({...p,parts:p.parts.map(item=>item.id===partId?{...item,note}:item)}));}}/></label>
          {mark?.cardPosition && <button type="button" disabled={saving} onClick={() => changeView(item => ({
            ...item, marks: item.marks.map(entry => entry.partId === partId ? { ...entry, cardPosition: undefined } : entry),
          }))}><Undo2 />恢复卡片自动位置</button>}
          {mark && <button type="button" disabled={saving} className="cmf-remove" onClick={() => {
            changeView(item => ({ ...item, marks: item.marks.filter(entry => entry.partId !== partId) })); resetSegmentation();
          }}><Trash2 />移除当前视图标注</button>}
        </> : <p>选择部件来编辑 CMF 规格。</p>}
      </aside>
    </div>
  </section>;
}
