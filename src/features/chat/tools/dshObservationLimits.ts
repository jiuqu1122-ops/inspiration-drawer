// Model observations are independent of the file or media produced by a task.
export const observationOperations: ReadonlyMap<string, string> = new Map([['document_render', 'render'], ['inspect_cad', 'cad_inspect'], ['read_media', 'media_read'], ['read_image', 'image_view'], ['view_image', 'image_view']]);
export const isDocumentPreview = (name: string) => name === 'document_render' || name === 'office_render';
export const isRhinoViewportTool = (name: string) =>
  name === 'rhino_review_viewport' || name === 'rhino_native_get_viewport_image';
export const isNativeImageReview = (name: string) => observationOperations.has(name) && name !== 'read_media';

export const isInspectionMedia = (name: string) => observationOperations.has(name) || name === 'office_render'
  || isRhinoViewportTool(name) || name === 'rhino_assess_reference_view' || name === 'rhino_native_headless_inspect'
  || name === 'blender_review_render' || name === 'create_forma_model';

export const isMcpObservationTool = (name: string) =>
  name === 'read_mcp_resource' || /^mcp__[a-zA-Z0-9_-]{1,59}$/.test(name);

// A document page is a separate image. Media contact sheets and CAD views
// continue to use their own smaller native receipt limits.
export function nativeFileImageLimit(tool: string) {
  if (tool === 'document_render') return 20;
  if (tool === 'read_image' || tool === 'view_image') return 1;
  return 4;
}
