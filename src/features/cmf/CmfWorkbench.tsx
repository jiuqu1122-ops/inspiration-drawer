import { confirm } from '../../app/components/AppConfirmation';
import { invoke } from '@tauri-apps/api/core';
import { AlignStartVertical, Box, Boxes, PanelsTopLeft, Check, ChevronDown, Copy, Download, Eye, EyeOff, Files, FolderOpen, ImagePlus, Images, Layers, Maximize2, Minimize2, Minus, MousePointer2, Plus, Redo2, Ruler, Save, Scaling, ScanLine, Sparkles, SwatchBook, Table2, Trash2, Undo2, Upload } from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ChangeEvent, type DragEvent, type MouseEvent } from 'react';
import { RoundedSelect } from '../../components/RoundedSelect';
import { buildCmfCsv, buildCmfSheet, saveCmfFile } from './cmfExport';
import { buildCmfSvg } from './cmfSvg';
import { applyCmfBom, cmfBomLabels, cmfColor, cmfDocumentFields, cmfMaterialName, inferCmfBomMapping, parseCmfCsv, readCmfProject, updateCmfMaterial,
  type CmfBomField, type CmfBomMapping, type CmfMark, type CmfMaterial, type CmfOverlay, type CmfPart, type CmfPoint, type CmfProject, type CmfView } from './cmfProject';
import { cmfCalloutLayout } from './cmfCalloutLayout';
import { maxCmfOverlays } from './cmfOverlays';
import { CmfOverlayPanel } from './CmfOverlayPanel';
import { maskFromIdImage, readCmfImage } from './cmfRaster';
import { CmfSheetPreview } from './CmfSheetPreview';
import { CmfMaterialLibrary } from './CmfMaterialLibrary';
import { CmfWelcome } from './CmfWelcome';
import { CmfSceneSwatch } from './CmfSceneSwatch';
import { materialTexture, type SceneSample } from './cmfSceneCatalog';
import { swatchHex } from './cmfLibraryModel';
import { CmfPartList } from './CmfPartList';
import { CmfReferencePanel } from './CmfReferencePanel';
import { CmfAiDialog } from './CmfAiDialog';
import type { CmfModelSettings } from './cmfAiFlow';
import { CmfDataView } from './CmfDataView';
import { CmfPdfExport } from './CmfPdfExport';
import { assignSample, cmfRows } from './cmfData';
import { useCmfHistory } from './cmfHistory';
import { exportDocumentPage, frontMatterView, summaryRows } from './cmfFrontMatter';
import { CmfSheetControls } from './CmfSheetControls';
import { useCmfSegmentation } from './useCmfSegmentation';
import { getAssetById } from '../../services/assetsApi';
import { DRAWER_ITEM_DRAG_TYPE } from '../dragData';
import { CHAT_ATTACHMENT_DROP, CHAT_ATTACHMENT_HOVER, drawerAttachmentSource, type ChatAttachmentDrop } from '../chat/attachments/chatLocalFileAttachments';
import './cmf.css';
import './cmfStudio.css';

type Props = CmfModelSettings & { selectedImage?: string; onProjectChange?: (project: CmfProject | null) => void; onOpenMcpSettings?: () => void };
const fields = Object.keys(cmfBomLabels) as CmfBomField[];
const maxProjectBytes = 192 * 1024 ** 2;
const modeOptions = [
  { value: 'pin', label: '标注点', icon: MousePointer2 },
  { value: 'resize', label: '图片大小', icon: Scaling },
  { value: 'overlay', label: '叠图', icon: Images },
  { value: 'id', label: 'ID 色图', icon: Layers },
  { value: 'sam', label: '本地分割', icon: ScanLine },
  { value: 'dimension', label: '尺寸', icon: Ruler },
] as const;
type Mode = typeof modeOptions[number]['value'];
type SheetDrag = { partId: string } | { sample: CmfMaterial };
const sheetDragType = 'application/x-drawer-cmf';

export function CmfWorkbench({ selectedImage, onProjectChange, onOpenMcpSettings, ...modelSettings }: Props) {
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
  const { project, getProject, dirty, isSaved, markSaved, setProject, loadProject, step, canUndo, canRedo } = useCmfHistory();
  const [dataView, setDataView] = useState(false);
  const [focused, setFocused] = useState(false);
  const [originalOnly, setOriginalOnly] = useState(false);
  const [showPdf, setShowPdf] = useState(false);
  const [showAi, setShowAi] = useState(false);
  const [cmfModel, setCmfModel] = useState('');
  const rows = useMemo(() => cmfRows(project), [project]);
  const pending = rows.filter(row => row.missing.length).length;
  useEffect(() => { onProjectChange?.(project); }, [onProjectChange, project]);
  useEffect(() => () => onProjectChange?.(null), [onProjectChange]);
  const [selectedPart, setPartId] = useState('');
  const [selectedView, setViewId] = useState('');
  const [selectedOverlay, setOverlayId] = useState('');
  const overlayFiles = useRef<HTMLInputElement>(null);
  const [mode, setMode] = useState<Mode>('pin');
  const [documentPage, setDocumentPage] = useState<'cover' | number>();
  const [library, setLibrary] = useState(false);
  const [openingScene, setOpeningScene] = useState<string>();
  useEffect(() => { if (library && openingScene !== undefined) setOpeningScene(undefined); }, [library, openingScene]);
  function openLibrary(id?: string) {
    setOpeningScene(id);
    setFocused(false);
    setLibrary(true);
  }
  const [showReference, setShowReference] = useState(false);
  const referenceButton = useRef<HTMLButtonElement>(null);
  const [renaming, setRenaming] = useState('');
  const [renameView, setRenameView] = useState('');
  const [include, setInclude] = useState(true);
  const [segmentationDraft, setSegmentationDraft] = useState<{ part: CmfPart; mark: CmfMark }>();
  const [busy, setBusy] = useState('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [bom, setBom] = useState<{ rows: string[][]; mapping: CmfBomMapping }>();
  const opening = useRef<HTMLInputElement>(null), images = useRef<HTMLInputElement>(null);
  const [incoming, setIncoming] = useState<CmfProject>();
  const openDialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = openDialog.current;
    if (!dialog || !incoming) return;
    dialog.showModal();
    return () => dialog.close();
  }, [incoming]);
  const bomInput = useRef<HTMLInputElement>(null), idInput = useRef<HTMLInputElement>(null);
  const replacement=useRef<HTMLInputElement>(null);
  const running = useRef(false);
  const editor = useRef<HTMLElement>(null);
  const [dragging, setDragging] = useState(false);
  const [sheetDrag, setSheetDrag] = useState<SheetDrag>();
  const allowSheetDrag = !busy && !originalOnly && !!project.views.length && mode === 'pin' && documentPage === undefined;
  const view = project.views.find(item => item.id === selectedView) ?? project.views[0];
  const viewId = view?.id ?? '';
  const layering = mode === 'overlay' && view && documentPage === undefined;
  const layers = view?.overlays ?? [];
  const overlay = layers.find(item => item.id === selectedOverlay) ?? layers[layers.length - 1];
  const part = selectedPart ? project.parts.find(item => item.id === selectedPart) ?? project.parts[0] : undefined;
  const partId = part?.id ?? '';
  const document = useMemo(() => {
    if(documentPage===undefined)return;
    try {return {view:frontMatterView(project,documentPage)};} catch(e){return {error:String(e)};}
  },[project,documentPage]);
  const segment = useCmfSegmentation(view, mode === 'sam' && documentPage === undefined);
  const draft = mode === 'sam' && documentPage === undefined ? segmentationDraft : undefined;
  const shownProject = draft ? { ...project, parts: [...project.parts, draft.part] } : project;
  const shownView = view && draft ? { ...view, marks: [...view.marks, draft.mark] } : view;
  const shownPartId = draft?.part.id ?? partId;
  const material = project.materials.find(item => item.id === part?.materialId);
  const pantone = material?.pantone && material.pantone.code === material.color && typeof material.pantone.sourceHex === 'string'
    && material.pantone.sourceHex.toUpperCase() === material.hex?.toUpperCase()
    && typeof material.pantone.section === 'string' && Number.isFinite(material.pantone.deltaE) ? material.pantone : undefined;
  const mark = view?.marks.find(item => item.partId === partId);
  const linked = material ? project.parts.filter(item => item.materialId === material.id).length : 0;

  function resetSegmentation() {
    setOriginalOnly(false);
    segment.reset();
    setSegmentationDraft(undefined);
    setInclude(true);
    setError('');
  }

  function chooseMode(next: Mode) {
    setOriginalOnly(false);
    if (next === 'overlay') setFocused(false);
    if (mode === next) return;
    resetSegmentation();
    setNotice('');
    setMode(next);
  }

  function historyStep(direction: 'undo' | 'redo') {
    if (running.current || draft || showPdf || (direction === 'undo' ? !canUndo : !canRedo)) return;
    resetSegmentation();
    if (mode === 'dimension') setMode('pin');
    setDocumentPage(undefined);
    setNotice('');
    setRenaming('');
    setRenameView('');
    step(direction);
  }

  function switchDataView(show: boolean) {
    if (draft || saving || dataView === show) return;
    setFocused(false);
    setShowReference(false);
    setDocumentPage(undefined);
    chooseMode('pin');
    setDataView(show);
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

  async function addViews(inputs: Array<{ name: string; source: Blob | string }>, asLayers = false) {
    if (!inputs.length) return;
    if (asLayers) {
      if (!view) throw new Error('请先添加产品图。');
      if (layers.length + inputs.length > maxCmfOverlays) throw new Error('每个视图最多叠放 ' + maxCmfOverlays + ' 张图片。');
    } else if (project.views.length + inputs.length > 20) throw new Error('最多可添加 20 个视图。');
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
      views.push({ id: crypto.randomUUID(), name: name.replace(/\.[^.]+$/, '').slice(0, 120) || '图片', ...await readCmfImage(file), marks: [] });
    }
    if (asLayers && view) {
      const { image, width, height } = cmfCalloutLayout(project, view);
      const added = views.map(({ id, name, image: data, width: w, height: h }, index) => ({
        id, name, image: data, width: w, height: h, opacity: 100, hidden: false, percent: 60,
        x: Math.min(1, (image.x + image.width / 2) / width + ((index + layers.length) % 5) * .025),
        y: Math.min(1, (image.y + image.height / 2) / height + ((index + layers.length) % 5) * .025),
      }));
      changeOverlays([...layers, ...added]);
      setOverlayId(added[added.length - 1].id);
      chooseMode('overlay');
      return;
    }
    setProject(current => ({ ...current, views: [...current.views, ...views] }));
    setDataView(false); setDocumentPage(undefined); setViewId(views[views.length - 1].id); resetSegmentation(); setMode('pin');
  }

  async function addDrawerView(id: string) {
    const asset = await getAssetById(id);
    if (!asset || asset.isDirectory || !['image', 'file'].includes(asset.type)) throw new Error('请拖入图片素材。');
    await addViews([{ source: drawerAttachmentSource(asset), name: asset.name || '产品图' }], !!layering);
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
        })), !!layering);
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

  function changeView(transform: (value: CmfView) => CmfView, field?: string) {
    setProject(current => ({ ...current, views: current.views.map(item => item.id === viewId ? transform(item) : item) }), field);
  }

  function changeOverlays(next: CmfOverlay[], gesture?: string) {
    const ids = new Set(next.map(item => item.id));
    changeView(current => ({
      ...current, overlays: next, marks: current.marks.filter(entry => !entry.overlayId || ids.has(entry.overlayId)),
    }), gesture && 'layers-' + viewId + '-' + gesture);
  }

  function alignOverlay() {
    if (!view || !overlay) return;
    const { width, height, image } = cmfCalloutLayout(project, view);
    changeOverlays(layers.map(item => item.id !== overlay.id ? item : {
      ...item, x: (image.x + image.width / 2) / width, y: (image.y + image.height / 2) / height, percent: 100,
    }));
  }

  function placeMark(point: CmfPoint, mask?: string, newIfMarked = false, overlayId?: string) {
    const creating = !part || Boolean(newIfMarked && mark);
    const next = creating ? makePart() : undefined;
    if (creating && !next) return;
    const target = next?.id ?? partId;
    setProject(current => ({
      ...current,
      parts: next ? [...current.parts, next] : current.parts,
      views: current.views.map(item => item.id === viewId
        ? { ...item, marks: [...item.marks.filter(entry => entry.partId !== target), { ...item.marks.find(entry => entry.partId === target), partId: target, point, mask, overlayId }] } : item),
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
      if (selected.materialId) {
        const linked = current.materials.find(item => item.id === selected.materialId);
        if (!linked) return current;
        const updated = updateCmfMaterial(linked, { [field]: value }, selected.name);
        if (updated[field] === linked[field]) return current;
        return { ...current, materials: current.materials.map(item => item === linked ? updated : item) };
      }
      const spec = { id: newId, name: selected.name || '新材质', color: '', material: '', finish: '', [field]: value };
      return { ...current, materials: [...current.materials, spec],
        parts: current.parts.map(item => item.id === partId ? { ...item, materialId: newId } : item) };
    }, 'material-' + partId + '-' + field);
  }
  function renamePart(id: string, name: string) {
    setProject(p=>({...p,parts:p.parts.map(item=>item.id===id?{...item,name}:item)}));
  }
  function applySample(sample:CmfMaterial) {
    const id = crypto.randomUUID();
    setProject(p => assignSample(p, new Set([partId]), sample, id));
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

  function createFromScene(sample: SceneSample) {
    const added = makePart();
    if (!added) return;
    const part = { ...added, name: sample.part };
    const id = crypto.randomUUID();
    setProject(current => assignSample({ ...current, parts: [...current.parts, part] }, new Set([part.id]), sample, id));
    selectPart(part.id);
  }

  function beginSheetDrag(event: DragEvent, source: SheetDrag) {
    if (!allowSheetDrag) return;
    event.dataTransfer.effectAllowed = 'copyMove';
    event.dataTransfer.setData(sheetDragType, 'cmf');
    setSheetDrag(source);
  }

  function dropOnSheet(event: DragEvent, source: SheetDrag) {
    if (!view || !allowSheetDrag || !(event.target instanceof Element)) return;
    const cardId = event.target.closest<HTMLElement>('[data-part-id]')?.dataset.partId;
    const photo = event.target.closest<HTMLElement>('.cmf-photo-image');
    const overlayId = photo?.dataset.overlayId;
    const sample = 'sample' in source ? source.sample : undefined;
    if (!(cardId && sample) && !photo) return;
    const added = sample && !cardId ? makePart() : undefined;
    if (added && sample && 'part' in sample && typeof sample.part === 'string') added.name = sample.part;
    const id = 'partId' in source ? source.partId : cardId || added?.id;
    if (!id) return;
    const rect = photo?.getBoundingClientRect();
    const clamp = (n: number) => Math.min(1, Math.max(0, n));
    const point = rect && { x: clamp((event.clientX - rect.left) / rect.width), y: clamp((event.clientY - rect.top) / rect.height) };
    const materialId = crypto.randomUUID();
    setProject(previous => {
      const next = added ? { ...previous, parts: [...previous.parts, added] } : previous;
      const applied = sample ? assignSample(next, new Set([id]), sample, materialId) : next;
      if (!point) return applied;
      return { ...applied, views: applied.views.map(item => {
        if (item.id !== view.id) return item;
        const marked = item.marks.some(mark => mark.partId === id);
        const marks = marked ? item.marks.map(mark => mark.partId === id
          ? { ...mark, point, overlayId, mask: overlayId ? undefined : mark.mask } : mark)
          : [...item.marks, { partId: id, point, overlayId }];
        return { ...item, marks };
      }) };
    });
    selectPart(id);
  }

  function pointImage(event: MouseEvent<HTMLButtonElement>) {
    if (!view || running.current || mode === 'dimension' || mode === 'resize' || mode === 'overlay') return;
    if (!event.detail) { setError('请使用指针在产品图上定位部件。'); return; }
    const rect = event.currentTarget.getBoundingClientRect();
    const clamp = (value: number) => Math.max(0, Math.min(1, value));
    const point = { x: clamp((event.clientX - rect.left) / rect.width), y: clamp((event.clientY - rect.top) / rect.height) };
    setError('');
    if (mode === 'pin') { placeMark(point, undefined, true, event.currentTarget.dataset.overlayId); return; }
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
  const canSave = !saving && !!(dirty || project.parts.length || project.views.length);
  const welcome = !project.parts.length && !view && !library;
  const swatch = material && swatchHex(material);
  function commitFields() {
    const root = workbench.current;
    const active = root?.ownerDocument.activeElement;
    if ((active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) && root?.contains(active)) active.blur();
    const invalid = root?.querySelector<HTMLInputElement>('.cmf-data td input:invalid, .cmf-hex:invalid');
    if (!invalid) return true;
    invalid.focus();
    invalid.reportValidity();
    return false;
  }

  async function writeProject(snapshot: CmfProject) {
    const data = new TextEncoder().encode(JSON.stringify(snapshot));
    if (data.length > maxProjectBytes) throw new Error('工程大于 192 MB，请拆成多个工程。');
    if (!await saveCmfFile(snapshot.name || '未命名 CMF', 'drawercmf', data)) return false;
    markSaved(snapshot);
    return true;
  }

  function saveProject() {
    if (!canSave || !commitFields()) return;
    void run('保存工程…', async () => {
      if (await writeProject(getProject())) setNotice('CMF 工程已保存。');
    });
  }

  function replaceProject(restored: CmfProject) {
    setDocumentPage(undefined); setFocused(false); setOriginalOnly(false); loadProject(restored);
    setViewId(restored.views[0]?.id ?? ''); selectPart(restored.parts[0]?.id ?? ''); setMode('pin'); setBom(undefined);
    setShowReference(false); setDataView(false); setRenaming(''); setRenameView(''); setLibrary(false); setOpeningScene(undefined);
  }

  function openProject() {
    if (!draft && commitFields()) opening.current?.click();
  }

  async function readProject(file: File) {
    if (file.size > maxProjectBytes) throw new Error('工程文件大于 192 MB。');
    const restored = readCmfProject(await file.text());
    restored.views = restored.views.map(item => ({ ...item, id: crypto.randomUUID() }));
    if (isSaved()) replaceProject(restored);
    else setIncoming(restored);
  }

  function confirmOpen(save: boolean) {
    if (!incoming) return;
    setIncoming(undefined);
    void run(save ? '保存工程…' : '打开工程…', async () => {
      const snapshot = getProject();
      if (save && !await writeProject(snapshot)) return;
      if (getProject() !== snapshot) throw new Error('当前工程有新的更改，请重新打开目标工程。');
      replaceProject(incoming);
    });
  }

  return <section ref={workbench} className="cmf-workbench" aria-label="CMF 工作台" tabIndex={-1} onDragEnd={() => setSheetDrag(undefined)} onKeyDown={event => {
    if (event.defaultPrevented || showAi || showPdf || incoming || event.nativeEvent.isComposing) return;
    if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 's') {
      event.preventDefault(); event.stopPropagation();
      saveProject();
      return;
    }
    if ((event.ctrlKey || event.metaKey) && !event.altKey && ['z', 'y'].includes(event.key.toLowerCase())) {
      if ((event.target as HTMLElement).closest('input, textarea, select, [contenteditable=true]')) return;
      event.preventDefault(); event.stopPropagation();
      historyStep(event.shiftKey || event.key.toLowerCase() === 'y' ? 'redo' : 'undo');
      return;
    }
    if (event.key !== 'Escape') return;
    const openMenus = event.currentTarget.querySelectorAll<HTMLDetailsElement>('details[data-cmf-popover][open]');
    if (openMenus.length) {
      openMenus.forEach(menu => { menu.open = false; });
      (openMenus[0].querySelector('summary') as HTMLElement | null)?.focus();
      event.stopPropagation();
    } else if (originalOnly) {
      event.stopPropagation();
      setOriginalOnly(false);
    } else if (focused) {
      event.stopPropagation();
      setFocused(false);
    } else if (mode === 'sam' || mode === 'dimension' || mode === 'resize' || mode === 'overlay') {
      event.stopPropagation();
      chooseMode('pin');
    }
  }}>
    <header className="cmf-header">
      <div className="cmf-document"><h2><Box aria-hidden="true"/>CMF</h2><input aria-label="工程名称" maxLength={120} value={project.name} disabled={saving}
        onChange={event => setProject({ ...project, name: event.target.value }, 'project-name')} />
        <div className="cmf-history">
          <button type="button" title="撤销 (Ctrl+Z)" aria-label="撤销" disabled={saving || !!draft || !canUndo} onClick={() => historyStep('undo')}><Undo2/></button>
          <button type="button" title="重做 (Ctrl+Shift+Z)" aria-label="重做" disabled={saving || !!draft || !canRedo} onClick={() => historyStep('redo')}><Redo2/></button>
        </div>
      </div>
      <div className="cmf-segmented cmf-modes" role="group" aria-label="工作视图">
        <button type="button" aria-pressed={!dataView} disabled={saving} onClick={() => switchDataView(false)}><MousePointer2/>标注</button>
        <button type="button" aria-pressed={dataView} disabled={saving || !!draft} onClick={() => switchDataView(true)}
          title={draft ? '请先应用或取消分割' : pending + ' 个部件待完善'}><Table2/>数据表{pending > 0 && <small>{pending}</small>}</button>
      </div>
      <div className="cmf-actions">
        <button ref={referenceButton} type="button" aria-label="色卡与知识库" title="色卡与知识库" aria-expanded={showReference} onClick={() => setShowReference(value => !value)}><SwatchBook /><span>色卡与知识库</span></button>
        <button type="button" aria-label="打开工程" title={draft ? '请先应用或取消分割' : '打开工程'} disabled={saving || !!draft} onClick={openProject}><FolderOpen/></button>
        <button type="button" aria-label="添加产品图" title="添加产品图" disabled={saving} onClick={() => images.current?.click()}><ImagePlus/><span>添加产品图</span></button>
        {view && selectedImage && <button type="button" disabled={saving} onClick={() => void run('读取所选图片…', addSelectedImage)}>使用当前选图</button>}
        <button type="button" title="导入 BOM" aria-label="导入 BOM" disabled={saving} onClick={() => bomInput.current?.click()}><Upload/><span>导入 BOM</span></button>
        <button className="cmf-save" type="button" aria-label="保存工程" disabled={!canSave} title="保存工程 (Ctrl+S)" onClick={saveProject}><Save/><span>保存</span></button>
        <details className="cmf-export" data-cmf-popover>
          <summary><Download size={15} />导出</summary>
          <div className="cmf-export-menu">
            {view && documentPage === undefined && <button type="button" disabled={saving || !!draft || !(view.marks.length || view.dimensions?.length)}
              title="仅导出标注和尺寸，保留原图纸大小，背景透明" onClick={event => {
                const menu = event.currentTarget.closest('details');
                if (menu) menu.open = false;
                void run('正在导出透明标注…', async () => {
                  const bytes = await buildCmfSheet(project, view, 'overlay');
                  if (await saveCmfFile(`${project.name} - ${view.name} - 标注层`, 'png', bytes)) setNotice('透明标注层已导出。');
                });
              }}>透明标注层 PNG</button>}
            {(['png', 'psd', 'svg', 'csv'] as const).map(format => <button key={format} type="button"
              title={format === 'svg' ? '当前产品视图。保留矢量标注并嵌入产品图。' : undefined}
              disabled={saving || (format === 'csv' ? !project.parts.length : !view || (format === 'svg' && documentPage !== undefined))} onClick={event => {
                const menu = event.currentTarget.closest('details');
                if (menu) menu.open = false;
                void run(`正在导出 ${format.toUpperCase()}…`, async () => {
                  const doc = document?.view;
                  if (format !== 'csv' && document?.error) throw new Error(document.error);
                  const file = format === 'csv' ? buildCmfCsv(project)
                    : format === 'svg' ? buildCmfSvg(project, view)
                    : doc ? await exportDocumentPage(doc,format,project.layout?.dpi ?? 300) : view && await buildCmfSheet(project, view, format);
                  const name = format === 'csv' ? `${project.name} - 汇总` : `${project.name} - ${doc?.name ?? view?.name}`;
                  if (file && await saveCmfFile(name, format, file)) setNotice(`${format.toUpperCase()} 已导出。`);
                });
              }}>{{ csv: '部件汇总 CSV', psd: '可编辑 PSD', svg: '矢量标注 SVG', png: '标注图 PNG' }[format]}</button>)}
            <button type="button" disabled={saving || (!view && !project.parts.length)} onClick={event => {
              const menu = event.currentTarget.closest('details');
              if (menu) menu.open = false;
              setError(''); setNotice(''); setShowReference(false); setShowPdf(true);
            }}>多页 PDF</button>
          </div>
        </details>
      </div>
    </header>
    {showAi && view && <CmfAiDialog {...modelSettings} project={project} view={view}
      layerId={layering && overlay && !overlay.hidden && overlay.opacity > 0 ? overlay.id : undefined}
      selectedModel={cmfModel} chooseModel={setCmfModel} close={() => setShowAi(false)}
      applied={({ project: annotated, added, firstPartId, recolored }, usage) => {
        setShowAi(false);
        if (added > 0 || recolored) {
          setProject(annotated);
          chooseMode('pin');
          setLibrary(false);
          setOriginalOnly(false);
          if (firstPartId) selectPart(firstPartId);
        }
        const message = recolored ? '已为 ' + recolored + ' 个部件补色号，可撤销。'
          : added ? '已标注 ' + added + ' 个部件，可撤销。材质和工艺需打样确认。' : '没有新的可标注部件，已保留现有标注。';
        setNotice([message, usage].filter(Boolean).join(' '));
      }}/>}
    {showPdf && <CmfPdfExport project={project} onClose={() => setShowPdf(false)} onSaved={setNotice}/>}
    {showReference && <CmfReferencePanel view={view}
      onClose={() => { setShowReference(false); referenceButton.current?.focus(); }}
      onOpenMcpSettings={onOpenMcpSettings ? () => { setShowReference(false); onOpenMcpSettings(); } : undefined}
      targets={project.parts} targetId={partId} targetHex={material ? cmfColor(material.hex ?? material.color) : undefined}
      canApply={Boolean(part && !draft && !saving)} onTarget={selectPart} onAddTarget={addPart}
      onApply={(hex, color) => {
        if (!part || draft || saving) return;
        const spec = { color, hex, material: material?.material || '', finish: material?.finish || '' };
        const name = material && material.name !== cmfMaterialName(material) ? material.name : cmfMaterialName(spec);
        applySample({ id: '', name, ...spec });
        setNotice(`已应用 ${color}。`);
      }} />}
    {incoming && <dialog ref={openDialog} className="cmf-ai cmf-open-dialog" aria-labelledby="cmf-open-title"
      aria-describedby="cmf-open-description" onCancel={() => setIncoming(undefined)}>
      <header><h2 id="cmf-open-title">保存当前工程的更改？</h2></header>
      <p id="cmf-open-description">打开“{incoming.name || '未命名 CMF'}”后，“{project.name || '未命名 CMF'}”中未保存的更改将无法撤销。</p>
      <footer>
        <button type="button" autoFocus onClick={() => setIncoming(undefined)}>取消</button>
        <button type="button" onClick={() => confirmOpen(false)}>放弃更改</button>
        <button type="button" className="cmf-primary" onClick={() => confirmOpen(true)}>保存并打开</button>
      </footer>
    </dialog>}
    <input hidden ref={opening} type="file" accept=".drawercmf" onChange={event => {
      if (draft || !commitFields()) { event.target.value = ''; return; }
      pickFile(event, '读取工程…', readProject);
    }} />
    <input hidden ref={images} type="file" multiple accept="image/png,image/jpeg,image/webp" onChange={event=>{
      const files=Array.from(event.target.files??[]); event.target.value='';
      if (files.length) void run('读取产品图…', () => addViews(files.map(file => ({ source: file, name: file.name }))));
    }}/> 
    <input hidden ref={overlayFiles} type="file" multiple aria-label="选择叠图文件" accept="image/png,image/jpeg,image/webp" onChange={event => {
      const files = Array.from(event.target.files ?? []); event.target.value = '';
      if (files.length) void run('正在添加叠图…', () => addViews(files.map(file => ({ name: file.name, source: file })), true));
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
    {dataView ? <CmfDataView project={project} rows={rows} disabled={saving} setProject={setProject} onAdd={addPart}
      onLocate={(id, target) => {
        switchDataView(false); setLibrary(false); selectPart(id);
        if (target) setViewId(target);
      }}/> : <div className="cmf-content" data-focused={focused && !!view} data-welcome={welcome}>
      <aside className="cmf-parts" data-library={library}>
        <div className="cmf-pane-tabs" role="group" aria-label="切换部件与材质库">
          <button type="button" aria-pressed={!library} onClick={() => setLibrary(false)}><Boxes/>部件</button>
          <button type="button" aria-pressed={library} onClick={() => openLibrary()}><SwatchBook/>材质库</button>
        </div>
        {library ? <CmfMaterialLibrary current={material} projectMaterials={rows.flatMap(row => row.material ?? [])}
          preferScenes initialScene={openingScene} targetName={part?.name}
          onCreatePart={!part && !draft && !saving && project.parts.length < 1000 ? createFromScene : undefined}
          canApply={!!part && !draft && !saving} apply={applySample}
          onSampleDrag={allowSheetDrag ? (event, sample) => beginSheetDrag(event, { sample }) : undefined}/>
          : <CmfPartList rows={rows} draft={draft?.part} view={shownView} selectedId={shownPartId} disabled={saving}
            renaming={renaming} setRenaming={setRenaming} onRename={renamePart} onSelect={selectPart} onAdd={addPart}
            onPartDrag={allowSheetDrag ? (event, partId) => beginSheetDrag(event, { partId }) : undefined}/>}
      </aside>
      <main className="cmf-editor" ref={editor} data-asset-drop-target="" data-dragging={dragging || undefined}
        data-internal-drag={sheetDrag && ('sample' in sheetDrag ? 'sample' : 'part')}
        onDragOver={event => {
          if (sheetDrag && event.dataTransfer.types.includes(sheetDragType)) {
            if (event.target instanceof Element && event.target.closest('sample' in sheetDrag ? '.cmf-photo-image, .cmf-spec-card' : '.cmf-photo-image')) {
              event.preventDefault(); event.dataTransfer.dropEffect = 'sample' in sheetDrag ? 'copy' : 'move';
            }
            return;
          }
          if (!event.dataTransfer.types.some(type => type === 'Files' || type === DRAWER_ITEM_DRAG_TYPE)) return;
          event.preventDefault(); event.dataTransfer.dropEffect = 'copy'; setDragging(true);
        }}
        onDragLeave={event => { if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDragging(false); }}
        onDrop={event => {
          if (sheetDrag && event.dataTransfer.types.includes(sheetDragType)) {
            event.preventDefault(); event.stopPropagation();
            setSheetDrag(undefined); dropOnSheet(event, sheetDrag); return;
          }
          const id = event.dataTransfer.getData(DRAWER_ITEM_DRAG_TYPE);
          const files = Array.from(event.dataTransfer.files);
          setDragging(false);
          if (!id && !files.length) return;
          event.preventDefault(); event.stopPropagation();
          void run('读取产品图…', () => id ? addDrawerView(id)
            : addViews(files.map(file => ({ source: file, name: file.name })), !!layering));
        }}>
        {view ? <>
          <div className="cmf-editor-tools">
            <div className="cmf-view-bar">
            <div className="cmf-views" aria-label="产品视图">{project.cover && <button aria-pressed={documentPage==="cover"} onClick={()=>{resetSegmentation();setDocumentPage("cover");}}>封面</button>}{project.views.map((item, index) => <button type="button" key={item.id} disabled={saving}
              title={item.name} aria-pressed={documentPage===undefined && item.id === viewId} onClick={() => {
                setDocumentPage(undefined);
                if (item.id === viewId) return;
                setViewId(item.id); resetSegmentation(); setMode('pin');
              }}><span>{String(index + 1).padStart(2, '0')}</span><span>{item.name}</span></button>)}{project.summary && Array.from({length:Math.max(1,Math.ceil(project.parts.length/summaryRows))},(_,i)=><button key={'summary'+i} aria-pressed={documentPage===i} onClick={()=>{resetSegmentation();setDocumentPage(i);}}>汇总 {i+1}</button>)}</div>
              <div className="cmf-view-actions" role="group" aria-label="视图操作">
                {documentPage === undefined && <>
                  <button type="button" title="重新排列当前页的标注卡片，保留锚点和尺寸" aria-label="整理标注"
                    disabled={saving || !!draft || originalOnly || !view.marks.some(entry => entry.cardPosition)}
                    onClick={() => changeView(current => ({ ...current,
                      marks: current.marks.map(entry => entry.cardPosition ? { ...entry, cardPosition: undefined } : entry),
                    }))}><AlignStartVertical/><span>整理标注</span></button>
                  <button type="button" title={originalOnly ? '返回标注视图 (Esc)' : '暂时隐藏标注，导出不受影响'}
                    aria-label={originalOnly ? '显示标注' : '查看原图'} aria-pressed={originalOnly}
                    onClick={() => setOriginalOnly(value => !value)}>
                    {originalOnly ? <EyeOff/> : <Eye/>}<span>{originalOnly ? '显示标注' : '原图'}</span>
                  </button>
                </>}
                <button type="button" title={focused ? '退出专注模式 (Esc)' : '专注模式，收起两侧面板'}
                  aria-label={focused ? '退出专注模式' : '专注模式'} aria-pressed={focused} onClick={() => setFocused(value => !value)}>
                  {focused ? <Minimize2/> : <Maximize2/>}
                </button>
              </div>
            </div>
            <div className="cmf-actions cmf-controls" onClick={e=>{
              if((e.target as HTMLElement).closest('.cmf-page-actions button')) {
                const details=(e.target as HTMLElement).closest('details'); if(details) details.open=false;
              }
            }}><div className="cmf-tool-group" role="group" aria-label="图纸设置">
              <details className="cmf-sheet-menu" data-cmf-popover name="cmf-sheet-menu"><summary title="页面" aria-label="页面"><Files /><span>页面</span><ChevronDown className="cmf-menu-chevron" /></summary><div className="cmf-popup cmf-page-actions">
                <button onClick={()=>{resetSegmentation();setProject(p=>({...p,cover:!p.cover}));setDocumentPage(project.cover?undefined:'cover');}}>{project.cover?'移除封面':'添加封面'}</button>
                <button onClick={()=>{resetSegmentation();setProject(p=>({...p,summary:!p.summary}));setDocumentPage(project.summary?undefined:0);}}>{project.summary?'移除汇总页':'添加汇总页'}</button>
                <button onClick={()=>images.current?.click()}>添加产品图</button>
                {documentPage===undefined && <>
                <button disabled={saving} onClick={() => setRenameView(view.id)}>重命名视图</button>
                <button disabled={saving || !!draft || project.views.length >= 20} onClick={() => {
                  const copy = { ...view, id: crypto.randomUUID(), name: view.name.slice(0, 114) + ' 副本' };
                  setProject(p => {
                    const pages = [...p.views];
                    pages.splice(p.views.findIndex(v => v.id === view.id) + 1, 0, copy);
                    return { ...p, views: pages };
                  });
                  setViewId(copy.id); chooseMode('pin'); setRenameView(copy.id);
                }}>复制视图</button>
                <button onClick={()=>replacement.current?.click()}>替换当前图片</button>
                {[-1,1].map(d=><button key={d} disabled={!project.views[project.views.indexOf(view)+d]} onClick={()=>setProject(p=>{const v=[...p.views];const i=v.findIndex(x=>x.id===view.id);if(!v[i+d])return p;[v[i],v[i+d]]=[v[i+d],v[i]];return {...p,views:v};})}>{d<0?'前移一页':'后移一页'}</button>)}
                <button onClick={async ()=>{if(!await confirm('移除当前产品视图及其标注？'))return;const rest=project.views.filter(v=>v.id!==view.id);setProject(p=>({...p,views:rest}));setViewId(rest[0]?.id??'');resetSegmentation();}}>移除当前视图</button></>}
              </div></details>
              {documentPage === undefined && <CmfSheetControls project={project} view={view} partId={shownPartId} setProject={setProject}/>}
              </div>
              {renameView === view.id && documentPage === undefined && <input autoFocus aria-label="视图名称"
                className="cmf-view-name" maxLength={120} defaultValue={view.name}
                onFocus={e => e.target.select()} onBlur={e => {
                  const name = e.currentTarget.value.trim();
                  if (name && name !== view.name) changeView(previous => ({ ...previous, name }));
                  setRenameView('');
                }} onKeyDown={e => {
                  if (e.nativeEvent.isComposing) return;
                  if (e.key === 'Enter') e.currentTarget.blur();
                  if (e.key === 'Escape') { e.stopPropagation(); setRenameView(''); }
                }}/>}
              {documentPage===undefined && <>
              <div className="cmf-segmented" role="group" aria-label="标注方式">
                <button type="button" className="cmf-ai-trigger" disabled={saving || !!draft} aria-label="AI 自动标注"
                  title={draft ? '请先完成或取消本地分割' : 'AI 自动标注'} aria-haspopup="dialog"
                  onClick={() => { setNotice(''); setError(''); setShowAi(true); }}><Sparkles/><span>AI 自动标注</span></button>
                {modeOptions.map(({value, label, icon: Icon}) => <button type="button" key={value}
                disabled={saving} title={label} aria-label={label} aria-pressed={mode === value} onClick={() => chooseMode(value)}><Icon aria-hidden="true" /><span>{label}</span></button>)}</div>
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
            pointImage={pointImage} mode={mode} originalOnly={originalOnly}
            overlays={{ selectedId: overlay?.id ?? '', select: setOverlayId, change: changeOverlays }}
            onResizeImage={(percent, gesture) => {
              if (saving || percent === (view.imagePercent ?? 100)) return;
              changeView(item => ({ ...item, imagePercent: percent }), gesture && 'image-size-' + view.id + '-' + gesture);
            }}
            finishResize={() => {
              chooseMode('pin');
              workbench.current?.focus({ preventScroll: true });
            }}
            onDimensionsChange={dimensions => changeView(item => ({ ...item, dimensions }))}
            points={mode === 'sam' ? segment.points : []}
            mask={mode === 'sam' ? segment.displayMask ?? (segment.points.length ? undefined : mark?.mask) : mode === 'id' ? mark?.mask : undefined}
            disabled={saving} imageDisabled={saving || (mode === 'id' && !view.idImage) || (mode === 'sam' && segment.model === 'missing')} />}
          {!originalOnly && documentPage===undefined && mode === 'sam' && <div className="cmf-segment-panel">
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
        </> : welcome ? <CmfWelcome onAdd={addPart} onProduct={() => images.current?.click()} onOpen={openProject}
          onSelected={selectedImage ? () => void run('读取所选图片…', addSelectedImage) : undefined}
          openScenes={openLibrary} disabled={saving}/> : <div className="cmf-empty"><ImagePlus size={28} /><h3>添加产品图</h3><p>从文件夹或软件抽屉拖入产品图，点选图片开始标注。</p>
          <div className="cmf-actions"><button className="cmf-primary" type="button" disabled={saving} onClick={() => images.current?.click()}>选择图片</button>
            {selectedImage && <button type="button" disabled={saving} onClick={() => void run('读取所选图片…', addSelectedImage)}>使用当前选图</button>}</div>
        </div>}
      </main>
      <aside className="cmf-inspector">
        {layering ? <CmfOverlayPanel layers={layers} selectedId={overlay?.id ?? ''} disabled={saving}
          onSelect={id => { setOverlayId(id); setOriginalOnly(false); }}
          onChange={changeOverlays} onAdd={() => overlayFiles.current?.click()}
          onClose={() => { chooseMode('pin'); workbench.current?.focus({ preventScroll: true }); }}
          onAlign={alignOverlay}/> : <>
        <div className="cmf-inspector-heading">
          <h3>{documentPage === undefined ? '部件属性' : '页面属性'}</h3>
          {documentPage === undefined && (draft || part) && <span className="cmf-part-code">{draft?.part.code ?? part?.code}</span>}
        </div>
        {documentPage!==undefined ? <><h2>{document?.view?.name}</h2><p>{document?.view?.width} × {document?.view?.height} px</p>
          {(Object.keys(cmfDocumentFields) as (keyof typeof cmfDocumentFields)[]).map(field => {
            const value = project.documentInfo?.[field] ?? '';
            return <label key={field}>{cmfDocumentFields[field]}<input key={value} disabled={saving} maxLength={80}
              placeholder={field === 'date' ? 'YYYY-MM-DD' : '选填'} defaultValue={value}
              onBlur={event => {
                const text = event.currentTarget.value.trim();
                if (text !== value) setProject(p => ({ ...p, documentInfo: { ...p.documentInfo, [field]: text } }));
              }}
              onKeyDown={event => {
                if (event.nativeEvent.isComposing) return;
                if (event.key === 'Escape') event.currentTarget.value = value;
                if (event.key === 'Enter' || event.key === 'Escape') event.currentTarget.blur();
              }} /></label>;
          })}
        </> : draft ? <>
          <label>部件名称<input value={draft.part.name} maxLength={240} disabled={saving}
            onChange={event => setSegmentationDraft({ ...draft, part: { ...draft.part, name: event.target.value } })} /></label>
          <p>应用蒙版后可编辑材质和 CMF 规格。</p>
        </> : part ? <>
          <label>部件名称<input value={part.name} maxLength={240} disabled={saving} onChange={event => {
            const value = event.target.value;
            setProject(current => ({ ...current, parts: current.parts.map(item => item.id === partId ? { ...item, name: value } : item) }), 'name-' + partId);
          }} /></label>
          <div className="cmf-material">
            <div className="cmf-material-preview"><h3>材质</h3>{linked > 1 && <p>{linked} 个部件共用</p>}</div>
            {material && swatch && <div className="cmf-inspector-sample">
              <CmfSceneSwatch texture={materialTexture(material)} hex={swatch}/>
              <span><b>{material.material || material.name}</b>{material.finish || '效果示意'}</span>
            </div>}
            <div className="cmf-material-link">
              <RoundedSelect aria-label="工程材质" value={part.materialId || ''} disabled={saving}
                options={[{ value: '', label: '未关联材质' }, ...project.materials.map(item => ({ value: item.id, label: item.name }))]}
                onChange={value => setPartMaterial(value || null)} className="workbench-control cmf-material-picker"
                menuClassName="cmf-material-menu" />
              <button type="button" aria-label="从材质库选择" title="从材质库选择" onClick={() => openLibrary()}><SwatchBook /></button>
              <button type="button" aria-label="新建材质" title="新建材质" disabled={saving} onClick={() => createMaterial()}><Plus /></button>
              {material && <button type="button" aria-label="复制为独立材质" title="复制为独立材质" disabled={saving} onClick={() => createMaterial(material)}><Copy /></button>}
            </div>
            {(['color', 'material', 'finish'] as const).map((field, index) => <div key={field} className="cmf-field">
              <div className="cmf-field-heading">
                <label htmlFor={`cmf-spec-${field}`}><span aria-hidden="true">{'CMF'[index]}</span>
                  {field === 'finish' ? '表面处理' : field === 'material' ? '基材' : cmfBomLabels[field]}</label>
                {field === 'color' && <button type="button" onClick={() => setShowReference(true)} disabled={saving}
                  title="从色卡 MCP 查找色号并应用到当前部件"><SwatchBook/>查色卡</button>}
              </div>
              <div className="cmf-field-value" data-pantone={field === 'color' && /^PANTONE\s/i.test(material?.color || '') || undefined}>
                {field === 'color' && <input type="color" aria-label="选择色值" disabled={saving} value={cmfColor(material?.hex ?? material?.color)}
                  onChange={event => updateMaterial('hex', event.target.value)} />}
                <input id={`cmf-spec-${field}`} disabled={saving} maxLength={240} value={material?.[field] ?? ''}
                  placeholder={['色名或色号', '例如 PC + ABS', '例如 喷砂、细磨砂'][index]} onChange={event => updateMaterial(field, event.target.value)} />
                {field === 'color' && <input key={part.id + ':' + (material?.hex ?? material?.color)} className="cmf-hex"
                  aria-label="十六进制色值" maxLength={7} disabled={saving} defaultValue={cmfColor(material?.hex ?? material?.color)}
                  onBlur={event => {
                    const input = event.currentTarget;
                    const value = input.value.trim();
                    input.setCustomValidity(/^#[a-f0-9]{6}$/i.test(value) ? '' : '色值需要六位 HEX，例如 #40688A。');
                    if (input.validity.valid && value !== input.defaultValue) updateMaterial('hex', value);
                  }}
                  onKeyDown={event => {
                    if (event.nativeEvent.isComposing) return;
                    if (event.key === 'Escape') { event.stopPropagation(); event.currentTarget.value = event.currentTarget.defaultValue; }
                    if (event.key === 'Enter' || event.key === 'Escape') event.currentTarget.blur();
                  }}/>}
              </div>
              {field === 'color' && pantone
                && <small className="cmf-pantone-match" title="数字化近似，生产请以实体色卡为准">
                  {pantone.section} · ΔE₀₀ {pantone.deltaE.toFixed(2)}
                </small>}
              {field === 'color' && material?.reviewColor && <small className="cmf-pantone-match" role="status">
                HEX 已更改，请复核保留的色号。
                <button type="button" disabled={saving} onClick={() => setProject(current => ({ ...current,
                  materials: current.materials.map(item => item.id === material.id ? { ...item, reviewColor: undefined } : item),
                }))}>已复核</button>
              </small>}
            </div>)}
            {material && <label>材质名称<input disabled={saving} maxLength={240} value={material.name}
              onChange={event => updateMaterial('name', event.target.value)} /></label>}
          </div>
          <label>备注<textarea rows={3} maxLength={2000} placeholder="色号、纹理编号等" value={part.note ?? ""} onChange={e=>{const note=e.target.value;setProject(p=>({...p,parts:p.parts.map(item=>item.id===partId?{...item,note}:item)}),'note-'+partId);}}/></label>
          {mark?.cardPosition && <button type="button" disabled={saving} onClick={() => changeView(item => ({
            ...item, marks: item.marks.map(entry => entry.partId === partId ? { ...entry, cardPosition: undefined } : entry),
          }))}><Undo2 />恢复卡片自动位置</button>}
          {mark && <button type="button" disabled={saving} className="cmf-remove" onClick={() => {
            changeView(item => ({ ...item, marks: item.marks.filter(entry => entry.partId !== partId) })); resetSegmentation();
          }}><Trash2 />移除当前视图标注</button>}
        </> : <div className="cmf-inspector-intro"><PanelsTopLeft/><h3>选取部件</h3>
          <p>在图上点击位置添加标注，或从材质库拖入样本。</p>
          <button type="button" disabled={saving} onClick={addPart}><Plus/>新建部件</button>
          {!library && <button type="button" onClick={() => openLibrary('')}><SwatchBook/>浏览场景材质</button>}
        </div>}
        </>}
      </aside>
    </div>}
  </section>;
}
