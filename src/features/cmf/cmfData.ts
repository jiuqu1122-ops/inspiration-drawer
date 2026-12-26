import { cmfMaterialName, type CmfMaterial, type CmfPart, type CmfProject, type CmfView } from './cmfProject';

export function cmfRows(project: CmfProject) {
  const materials = new Map(project.materials.map(item => [item.id, item]));
  const tagged = new Map<string, CmfView[]>();
  const codes = new Map<string, number>();
  for (const part of project.parts) codes.set(part.code.trim(), (codes.get(part.code.trim()) ?? 0) + 1);
  for (const view of project.views) {
    for (const { partId } of view.marks) {
      const views = tagged.get(partId) ?? [];
      views.push(view);
      tagged.set(partId, views);
    }
  }
  return project.parts.map(part => {
    const material = part.materialId ? materials.get(part.materialId) : undefined;
    const views = tagged.get(part.id) ?? [];
    const missing: string[] = [];
    if (!part.code.trim()) missing.push('编号');
    else if (codes.get(part.code.trim())! > 1) missing.push('编号重复');
    if (!part.name.trim() || part.name === '新部件') missing.push('名称');
    if (!material?.color.trim() && !material?.hex) missing.push('颜色');
    if (!material?.material.trim()) missing.push('基材');
    if (!material?.finish.trim()) missing.push('工艺');
    if (!views.length) missing.push('标注');
    const keywords = [part.code, part.name, part.note, material?.name, material?.color, material?.hex, material?.material,
      material?.finish, ...views.map(view => view.name)].join(' ').toLowerCase();
    return { part, material, views, missing, keywords };
  });
}

export type CmfDataField = 'name' | 'code' | 'note' | 'material' | 'color' | 'hex' | 'finish';

export function dataIssue(project: CmfProject, part: CmfPart, field: CmfDataField, value: string) {
  if (field === 'code' && !value) return '部件编号不能为空。';
  if (field === 'code' && project.parts.some(item => item.id !== part.id && item.code.trim() === value)) return '此编号已被其他部件使用。';
  if (field === 'hex' && value && !/^#[0-9a-f]{6}$/i.test(value)) return '色值需要六位 HEX，例如 #40688A。';
  return '';
}

// A row edit is scoped to that part. Do not change other parts using the same material.
export function editCmfRow(project: CmfProject, id: string, field: CmfDataField, value: string, newId: string): CmfProject {
  const part = project.parts.find(item => item.id === id);
  if (!part || dataIssue(project, part, field, value)) return project;
  const replace = (patch: Partial<CmfPart>) => project.parts.map(item => item.id === id ? { ...item, ...patch } : item);
  if (field === 'name' || field === 'code' || field === 'note') {
    return (part[field] ?? '') === value ? project : { ...project, parts: replace({ [field]: value }) };
  }
  const linked = project.materials.find(item => item.id === part.materialId);
  if ((linked?.[field] ?? '') === value) return project;
  const spec: Omit<CmfMaterial, 'id'> = { ...(linked ?? { name: part.name || part.code, color: '', material: '', finish: '' }),
    [field]: field === 'hex' ? value || undefined : value };
  if (field === 'color' && /^#[0-9a-f]{6}$/i.test(value)) spec.hex = value;
  if ((field === 'color' || field === 'hex') && linked?.pantone) spec.pantone = undefined;
  if (linked && linked.name === cmfMaterialName(linked)) spec.name = cmfMaterialName(spec) || part.name;
  if (linked && !project.parts.some(item => item.id !== id && item.materialId === linked.id)) {
    return { ...project, materials: project.materials.map(item => item.id === linked.id ? { ...item, ...spec } : item) };
  }
  return { ...project, parts: replace({ materialId: newId }),
    materials: [...project.materials, { ...spec, id: newId, name: linked && spec.name === linked.name ? part.name || part.code : spec.name }] };
}

export function assignSample(project: CmfProject, ids: ReadonlySet<string>, sample: CmfMaterial, newId: string): CmfProject {
  const { name, color, hex, material, finish } = sample;
  const same = project.materials.find(item => item.name === name && item.color === color && item.hex === hex
    && item.material === material && item.finish === finish);
  const materialId = same?.id ?? newId;
  if (!project.parts.some(item => ids.has(item.id) && item.materialId !== materialId)) return project;
  return { ...project, materials: same ? project.materials : [...project.materials, { id: materialId, name, color, hex, material, finish }],
    parts: project.parts.map(item => ids.has(item.id) ? { ...item, materialId } : item) };
}

export function removeCmfParts(project: CmfProject, ids: ReadonlySet<string>): CmfProject {
  return { ...project, parts: project.parts.filter(item => !ids.has(item.id)), views: project.views.map(view =>
    ({ ...view, marks: view.marks.filter(mark => !ids.has(mark.partId)) })) };
}
