import { imageOutputFailures, pendingImageReceipt, pendingImageRequests } from './chatImageOutputOperation';

export type ChatSearchResultItem = {
  title: string;
  url: string;
  snippet?: string;
  content?: string;
  publishedAt?: string | null;
  readStatus?: 'read' | 'discovery_only';
  readNote?: string;
  leadOnly?: true;
  documentLinks?: Array<{ title: string; url: string }>;
};

const searchText = (value: unknown, limit: number) => {
  const text = typeof value === 'string' ? value.trim() : '';
  return text.length > limit ? `${text.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, '')}…` : text || undefined;
};

const searchLink = (value: unknown) => {
  if (!value || typeof value !== 'object') return;
  const item = value as Record<string, unknown>;
  const title = searchText(item.title, 240);
  const url = typeof item.url === 'string' ? item.url.trim() : '';
  if (!title || url.length > 1800 || !/^https?:\/\//i.test(url)) return;
  try {
    const parsed = new URL(url);
    if (!parsed.username && !parsed.password) return { title, url };
  } catch { return; }
};

export const readChatSearchResultItem = (value: unknown): ChatSearchResultItem | undefined => {
  const link = searchLink(value);
  if (!link) return;
  const item = value as Record<string, unknown>;
  const readNote = searchText(item.readNote, 120);
  if (readNote === 'no_query_overlap') return;
  const readStatus = item.readStatus === 'read' || item.readStatus === 'discovery_only' ? item.readStatus : undefined;
  const content = readStatus === 'discovery_only' ? undefined : searchText(item.content, 1400);
  const documentLinks = Array.isArray(item.documentLinks)
    ? item.documentLinks.slice(0, 3).map(searchLink).filter(link => link !== undefined)
    : [];
  return {
    ...link,
    snippet: searchText(item.snippet, 520),
    content,
    publishedAt: item.publishedAt === null ? null : searchText(item.publishedAt, 80),
    ...(readStatus && { readStatus }),
    ...(readNote && { readNote }),
    ...(readStatus && !content && { leadOnly: true }),
    ...(documentLinks.length && { documentLinks }),
  };
};

const compactImageProgress = (record: Record<string, unknown>) => {
  const hasMedia = Array.isArray(record.results) && record.results.some(row => Array.isArray(row?.media) && row.media.length);
  const counts = record.outputCounts as Record<string, unknown> | undefined;
  return {
    ...pendingImageReceipt(pendingImageRequests(record), hasMedia),
    ...(record.partial === true && { partial: true }),
    ...(counts && { outputCounts: { requested: Number(counts.requested), succeeded: Number(counts.succeeded),
      failed: Number(counts.failed), pending: Number(counts.pending) } }),
  };
};

export const compactChatToolResult = (name: string, value: unknown): unknown => {
  if (!value || typeof value !== 'object') return value;
  const record = value as Record<string, unknown>;
  if (name === 'inspect_github_skill') {
    return { ...record, candidates: (Array.isArray(record.candidates) ? record.candidates : []).map((p: Record<string, unknown>) => ({
      ...p, fileCount: Array.isArray(p.files) ? p.files.length : 0,
      files: Array.isArray(p.files) ? p.files.slice(0, 24) : [],
      fileListPartial: Array.isArray(p.files) && p.files.length > 24,
    })) };
  }
  // Skill text is budgeted/paginated before execution. Never silently clip instructions or resources.
  if (name === 'web_search') {
    const results = Array.isArray(record.results) ? record.results : [];
    const compact = (rows: unknown[]) => {
      const candidates = rows.map(readChatSearchResultItem).filter(item => item !== undefined);
      const seen = new Set<string>();
      // Spend the excerpt budget on pages we actually read, then on remaining discovery leads.
      return [...candidates.filter(item => item.content), ...candidates.filter(item => !item.content)].filter(item => {
        if (seen.has(item.url)) return false;
        seen.add(item.url);
        return true;
      }).slice(0, 10);
    };
    if (Array.isArray(record.groups)) {
      const excerpts: ReturnType<typeof compact> = [];
      const groups = record.groups.map(group => {
        if (group.error) return group;
        const offset = group.resultOffset;
        const rows = compact(results.slice(offset, offset + group.resultCount));
        const resultOffset = excerpts.length;
        excerpts.push(...rows);
        return { ...group, resultOffset, resultCount: rows.length };
      });
      return { groups, results: excerpts };
    }
    return {
      query: record.query,
      provider: record.provider,
      searchedAt: record.searchedAt,
      ...(record.error ? { error: record.error } : {}),
      results: compact(results),
    };
  }
  if (name === 'search_assets') {
    const candidates = Array.isArray(record.inspirationCandidates)
      ? record.inspirationCandidates
      : Array.isArray(record.items) ? record.items : [];
    return {
      items: candidates.slice(0, 8).map(value => {
        const item = value && typeof value === 'object' ? value as Record<string, unknown> : {};
        return {
          id: item.id || item.itemId,
          name: item.name,
          type: item.type || 'image',
          thumbnail: item.thumbnail,
          description: item.description || item.reason,
        };
      }),
    };
  }
  if (name === 'batch_image_operation') {
    const results = Array.isArray(record.results) ? record.results : [];
    return {
      ok: record.ok === true,
      operation: 'batch_image_operation',
      ...compactImageProgress(record),
      phase: record.phase,
      instruction: String(record.instruction || '').slice(0, 2_000),
      total: Number(record.total) || 0,
      started: Number(record.started) || 0,
      active: Number(record.active) || 0,
      completed: Number(record.completed) || 0,
      succeeded: Number(record.succeeded) || 0,
      failed: Number(record.failed) || 0,
      cancelled: record.cancelled === true,
      ...(record.canvasInsertion ? { canvasInsertion: record.canvasInsertion } : {}),
      results: results.map(value => {
        const item = value && typeof value === 'object' ? value as Record<string, unknown> : {};
        const media = Array.isArray(item.media) ? item.media : [];
        return {
          attachmentId: item.attachmentId,
          ...(Array.isArray(item.failures) && { failures: imageOutputFailures(item) }),
          status: item.status,
          error: item.error ? String(item.error).slice(0, 500) : undefined,
          media: media.flatMap(value => {
            const output = value && typeof value === 'object' ? value as Record<string, unknown> : {};
            const url = String(output.url || '').trim();
            const path = String(output.path || '').trim();
            if (!path && !/^https:\/\//i.test(url)) return [];
            return [{
              id: output.id,
              type: output.type || 'image',
              path: path || undefined,
              url: /^https:\/\//i.test(url) ? url : undefined,
              thumbnail: output.thumbnail,
              assetId: output.assetId,
              prompt: output.prompt,
              name: output.name,
            }];
          }),
        };
      }),
    };
  }
  if (name === 'generate_image_variants') {
    const results = Array.isArray(record.results) ? record.results : [];
    return {
      ok: record.ok === true,
      operation: 'generate_image_variants',
      ...compactImageProgress(record),
      sharedRequirements: String(record.sharedRequirements || '').slice(0, 2_000),
      total: Number(record.total) || 0,
      completed: Number(record.completed) || 0,
      succeeded: Number(record.succeeded) || 0,
      failed: Number(record.failed) || 0,
      cancelled: record.cancelled === true,
      ...(record.canvasInsertion ? { canvasInsertion: record.canvasInsertion } : {}),
      results: results.map(value => {
        const item = value && typeof value === 'object' ? value as Record<string, unknown> : {};
        const media = Array.isArray(item.media) ? item.media : [];
        return {
          variantIndex: item.variantIndex,
          ...(item.status === 'pending' && typeof item.clientRequestId === 'string' && { clientRequestId: item.clientRequestId }),
          name: item.name,
          prompt: String(item.prompt || '').slice(0, 2_000),
          status: item.status,
          error: item.error ? String(item.error).slice(0, 500) : undefined,
          media: media.flatMap(value => {
            const output = value && typeof value === 'object' ? value as Record<string, unknown> : {};
            const url = String(output.url || '').trim();
            const path = String(output.path || '').trim();
            if (!path && !/^https:\/\//i.test(url)) return [];
            return [{
              id: output.id,
              type: 'image',
              path: path || undefined,
              url: /^https:\/\//i.test(url) ? url : undefined,
              thumbnail: output.thumbnail,
              assetId: output.assetId,
              prompt: output.prompt,
              name: output.name || item.name,
            }];
          }),
        };
      }),
    };
  }
  return value;
};

// Never include the host-resolved absolute path or raw-file fingerprint when
// replaying a screenshot receipt, including in summary and recovery prompts.
export function imageReviewForProvider(value: Record<string, unknown>) {
  const visible = { ...value };
  delete visible.sourcePath;
  delete visible.sourceSha256;
  delete visible.nativeObservation;
  return visible;
}

export function providerReceiptExcerpt(call: { toolName: string; resultJson?: string | null }, length: number) {
  if (call.toolName !== 'read_image' && call.toolName !== 'view_image') return call.resultJson?.slice(0, length);
  if (!call.resultJson) return;
  try {
    return JSON.stringify(imageReviewForProvider(JSON.parse(call.resultJson))).slice(0, length);
  } catch { return; }
}

export const compactChatToolResultForProvider = (name: string, value: unknown): unknown => {
  const compact = compactChatToolResult(name, value);
  if (name === 'read_image' || name === 'view_image') {
    return compact && typeof compact === 'object' ? imageReviewForProvider(compact as Record<string, unknown>) : {};
  }
  if (['rhino_review_viewport', 'rhino_native_get_viewport_image', 'read_media'].includes(name) && compact && typeof compact === 'object') {
    const { rhinoStepPreview: _uiMarker, mediaReadPreview: _mediaUiMarker, ...receipt } = compact as Record<string, unknown>;
    void _uiMarker;
    void _mediaUiMarker;
    return receipt;
  }
  if((name==='create_svg'||name==='create_file')&&compact&&typeof compact==='object'){const {svgSource: _source,...receipt}=compact as Record<string,unknown>;void _source;return receipt;}
  if(name==='animate_ui_prototype'&&compact&&typeof compact==='object'){
    const {prototypeDocument: _document,...receipt}=compact as Record<string,unknown>;
    void _document;return receipt;
  }
  if (!['batch_image_operation', 'generate_image_variants'].includes(name)
    || !compact || typeof compact !== 'object') return compact;
  const record = compact as Record<string, unknown>;
  return {
    ...record,
    results: (Array.isArray(record.results) ? record.results : []).map(value => {
      const result = value && typeof value === 'object' ? value as Record<string, unknown> : {};
      return {
        attachmentId: result.attachmentId,
        variantIndex: result.variantIndex,
        ...(result.status === 'pending' && typeof result.clientRequestId === 'string' && { clientRequestId: result.clientRequestId }),
        ...(Array.isArray(result.failures) && { failures: result.failures }),
        name: result.name,
        prompt: result.prompt,
        status: result.status,
        error: result.error,
        media: (Array.isArray(result.media) ? result.media : []).map(value => {
          const media = value && typeof value === 'object' ? value as Record<string, unknown> : {};
          return {
            id: media.id,
            type: media.type,
            assetId: media.assetId,
            url: /^https:\/\//i.test(String(media.url || '')) ? media.url : undefined,
            name: media.name,
          };
        }),
      };
    }),
  };
};

export const serializeChatToolResult = (value: unknown) => {
  try { return JSON.stringify(value ?? null); } catch (_) { return JSON.stringify({ error: String(value) }); }
};
