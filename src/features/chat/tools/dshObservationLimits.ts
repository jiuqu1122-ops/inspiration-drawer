export const isMcpObservationTool = (name: string) =>
  name === 'read_mcp_resource' || /^mcp__[a-zA-Z0-9_-]{1,59}$/.test(name);

// A document page is a separate image. Media contact sheets and CAD views
// continue to use their own smaller native receipt limits.
export function nativeFileImageLimit(tool: string) {
  if (tool === 'document_render') return 20;
  if (tool === 'read_image' || tool === 'view_image') return 1;
  return 4;
}
