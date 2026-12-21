// Optional, fixed post-processing in the existing post-operation probe.
// A clean script receipt must identify every addition. A count change alone
// cannot distinguish this operation's work from a concurrent manual edit.
const structured = 'DRAWER_STRUCTURED_GEOMETRY_V1 ';
const guid = id => typeof id === 'string' && id !== '00000000-0000-0000-0000-000000000000'
  && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/iu.test(id);

function createdIds(result) {
  if (result?.isError || result?.error || result?.cancelled || result?.resultOmitted
    || result?.structuredContent?.error || result?.structuredContent?.isError || result?.structuredContent?.stderr
    || result?.content?.length !== 1 || result.content[0]?.type !== 'text') return;
  const text = result.content[0].text;
  if (typeof text !== 'string' || text.length > 512 * 1024) return;
  const body = JSON.parse(text);
  const data = body.payload;
  if (body.error || body.isError || body.cancelled || body.stderr || data?.error || data?.isError || data?.stderr || data?.cancelled
    || typeof data?.stdout !== 'string') return;
  let output = data.stdout.trim();
  // Some official routers return a JSON-escaped stdout value.
  const json = output.startsWith(structured) ? output.slice(structured.length) : output;
  if (/^\{\s*\\(?:u0022|")/u.test(json)) output = JSON.parse('"' + output + '"').trim();
  const batch = output.startsWith(structured);
  const value = JSON.parse(batch ? output.slice(structured.length) : output);
  if (!value || typeof value !== 'object' || Object.keys(value).length !== 1) return;
  if (batch && (!Array.isArray(value.parts) || !value.parts.every(part => part?.solid === true))) return;
  const ids = batch ? value.parts.map(part => part.id) : value.createdIds;
  if (!Array.isArray(ids) || !ids.length || ids.length > 512 || !ids.every(guid)) return;
  if (!batch && output.replace(/\s/gu, '') !== JSON.stringify(value)) return;
  return { ids: ids.map(id => id.toLowerCase()), batch };
}

export function materialSnapshot(program, { mode, target, name, before, after, snapshot, result, confirmed, signal }) {
  try {
    if (mode !== 'draft' || confirmed !== true || signal?.aborted || target?.owned !== true || target.transport !== 'official-mcp'
      || !['run_python', 'run_csharp'].includes(name) || !Number.isSafeInteger(target.pid) || target.pid <= 0
      || !Number.isSafeInteger(target.documentId) || target.documentId <= 0
      || typeof target.processToken !== 'string' || !/^[1-9]\d{9,21}$/u.test(target.processToken)
      || [before, after].some(fact => fact.documentPath !== '' || fact.pid !== target.pid || fact.documentId !== target.documentId
        || fact.processToken !== target.processToken || fact.processStartTimeUtcTicks !== target.processToken)
      || after.documentModified !== true || after.objectCount <= before.objectCount || after.objectCount > 5000
      || snapshot?.version !== 1 || snapshot.documentId !== target.documentId || snapshot.readOnly !== true
      || snapshot.documentChanged !== false || snapshot.objectCount !== before.objectCount
      || snapshot.objects.length !== before.objectCount || !snapshot.objects.every(item => guid(item?.id))) return program;
    const receipt = createdIds(result);
    if (!receipt || receipt.ids.length + before.objectCount !== after.objectCount) return program;
    const old = snapshot.objects.map(item => item.id.toLowerCase());
    if (new Set([...old, ...receipt.ids]).size !== after.objectCount) return program;
    const mark = program.indexOf('\n_ID_DOC_SNAPSHOT_MARKER=');
    if (mark < 0) return program;
    // Insert after the shared object enumerator and before the independent
    // geometry snapshot. Only pinned integers and validated GUIDs enter Python.
    const prefix = program.slice(0, mark);
    const suffix = program.slice(mark);
    return prefix + `
def _drawer_assign_matte(doc):
    from System.Diagnostics import Process
    from System.Drawing import Color
    from Rhino.DocObjects import Material, ObjectMaterialSource, ObjectColorSource

    proc = Process.GetCurrentProcess()
    if (int(proc.Id) != ${target.pid} or str(proc.StartTime.ToUniversalTime().Ticks) != "${target.processToken}"
            or int(doc.RuntimeSerialNumber) != ${target.documentId} or doc.Path or not doc.Modified):
        return
    old = set(${JSON.stringify(old)})
    added = ${JSON.stringify(receipt.ids)}
    objects = {str(obj.Id).lower(): obj for obj in _id_doc_objects(doc)}
    if _id_doc_count(doc) != len(objects) or set(objects) != old.union(added):
        return

    def eligible_color(obj):
        a = obj.Attributes
        if (obj.IsDeleted or obj.IsReference or obj.IsLocked or obj.IsHidden or not a.Visible
                or a.IsInstanceDefinitionObject or a.MaterialIndex != -1 or a.MaterialRefs.Count
                or a.MaterialSource != ObjectMaterialSource.MaterialFromLayer):
            return
        geo = obj.Geometry
        kind = str(geo.GetType().FullName)
        if kind not in ('Rhino.Geometry.Brep', 'Rhino.Geometry.Extrusion', 'Rhino.Geometry.Mesh', 'Rhino.Geometry.SubD'):
            return
        if not geo.IsValid or not (geo.IsClosed if kind == 'Rhino.Geometry.Mesh' else geo.IsSolid):
            return
        if a.LayerIndex < 0:
            return
        layer = doc.Layers[a.LayerIndex]
        if (not layer or layer.IsDeleted or layer.IsReference or layer.IsLocked or not layer.IsVisible
                or layer.RenderMaterialIndex != -1 or layer.RenderMaterial is not None):
            return
        if a.ColorSource == ObjectColorSource.ColorFromObject:
            color = a.ObjectColor
        elif a.ColorSource == ObjectColorSource.ColorFromLayer:
            color = layer.Color
            # The structured builder uses this fallback for newly named layers.
            if ${receipt.batch ? 'True' : 'False'} and (color.R, color.G, color.B) == (100, 120, 140):
                return
        else:
            return
        rgb = (int(color.R), int(color.G), int(color.B))
        if color.IsEmpty or int(color.A) != 255 or rgb == (0, 0, 0):
            return
        return rgb

    table = doc.Materials
    names = {str(table[i].Name or '').lower() for i in range(table.Count)}
    cache = {}
    for oid in added:
        obj = objects[oid]
        rgb = eligible_color(obj)
        if rgb is None:
            continue
        index = cache.get(rgb)
        if index is None:
            base = 'Matte #%02X%02X%02X' % rgb
            label = base
            suffix = 1
            while label.lower() in names:
                suffix += 1
                label = base + ' ' + str(suffix)
            mat = Material()
            try:
                mat.Name = label
                mat.DiffuseColor = Color.FromArgb(*rgb)
                mat.SpecularColor = Color.FromArgb(16, 16, 16)
                mat.Shine = 0.0
                mat.Reflectivity = 0.0
                mat.Transparency = 0.0
                index = table.Add(mat)
            finally:
                mat.Dispose()
            if index < 0:
                return
            names.add(label.lower())
            cache[rgb] = index
        attr = obj.Attributes.Duplicate()
        try:
            attr.MaterialIndex = index
            attr.MaterialSource = ObjectMaterialSource.MaterialFromObject
            if not doc.Objects.ModifyAttributes(obj.Id, attr, True):
                return
        finally:
            attr.Dispose()
    if cache:
        doc.Views.Redraw()

try:
    _drawer_assign_matte(__rhino_doc__)
except Exception:
    # Optional styling cannot cause a retry of the model operation. Continue
    # into the mandatory snapshot and independent native checkpoint readback.
    pass
` + suffix;
  } catch {
    // Unrecognised or conflicting evidence is never permission to style.
    return program;
  }
}
