import { describe, expect, it } from 'vitest';
import {
  compactChatToolResult,
  compactChatToolResultForProvider,
  providerReceiptExcerpt,
  serializeChatToolResult,
} from './chatToolResult';

describe('Chat tool-result compaction', () => {
  it('bounds web-search excerpts before the next model request', () => {
    const compacted = compactChatToolResult('web_search', {
      query: '最新新闻',
      provider: 'test',
      results: Array.from({ length: 12 }, (_, index) => ({
        title: `result-${index}`,
        url: `https://example.com/${index}`,
        snippet: 's'.repeat(2_000),
        content: 'c'.repeat(8_000),
      })),
    }) as { results: Array<{ snippet?: string; content?: string }> };

    expect(compacted.results).toHaveLength(10);
    expect(compacted.results[0].snippet?.length).toBeLessThanOrEqual(521);
    expect(compacted.results[0].content?.length).toBeLessThanOrEqual(1_401);
    expect(serializeChatToolResult(compacted).length).toBeLessThan(10 * 2_200);
  });

  it('carries native provenance through the local receipt and provider compaction', () => {
    const document = { title: 'Download report', url: 'https://example.com/report.pdf' };
    const source = {
      results: [
        { title: 'Report page', url: 'https://example.com/report', content: 'Visible report text.',
          readStatus: 'read', readNote: 'selected_excerpt', publishedAt: null, documentLinks: [document] },
        { title: 'Indexed title', url: 'https://example.com/indexed', snippet: 'Index summary',
          content: 'Unexpected text', readStatus: 'discovery_only', readNote: 'document_links_only',
          documentLinks: [document, { title: 'Local file', url: 'file:///private.pdf' }] },
        { title: 'Unrelated page', url: 'https://example.com/unrelated', readStatus: 'discovery_only', readNote: 'no_query_overlap' },
        { title: 'Legacy result', url: 'https://example.com/legacy', snippet: 'Historical snippet' },
      ],
    };
    const receipt = compactChatToolResult('web_search', source);
    const provider = compactChatToolResultForProvider('web_search', receipt);
    const expected = { results: [
      { title: 'Report page', url: 'https://example.com/report', content: 'Visible report text.',
        readStatus: 'read', readNote: 'selected_excerpt', publishedAt: null, documentLinks: [document] },
      { title: 'Indexed title', url: 'https://example.com/indexed', snippet: 'Index summary',
        readStatus: 'discovery_only', readNote: 'document_links_only', leadOnly: true, documentLinks: [document] },
      { title: 'Legacy result', url: 'https://example.com/legacy', snippet: 'Historical snippet' },
    ] };
    expect(JSON.parse(serializeChatToolResult(receipt))).toEqual(expected);
    expect(JSON.parse(serializeChatToolResult(provider))).toEqual(expected);
  });

  it('excludes off-topic results before applying the result limit and preserves old errors', () => {
    const offTopic = Array.from({ length: 5 }, (_, i) => ({
      title: 'Off-topic hit', url: `https://example.com/off-topic/${i}`, readStatus: 'discovery_only', readNote: 'no_query_overlap',
    }));
    const relevant = { title: 'Relevant page', url: 'https://example.com/relevant', readStatus: 'read', content: 'Article.' };
    expect(compactChatToolResult('web_search', { results: offTopic })).toMatchObject({ results: [] });
    expect(compactChatToolResult('web_search', { results: [...offTopic, relevant] })).toMatchObject({ results: [relevant] });
    expect(compactChatToolResult('web_search', { error: 'index unavailable' })).toMatchObject({ error: 'index unavailable', results: [] });
  });

  it('keeps batch media usable locally while hiding paths and inline data from the provider', () => {
    const source = {
      ok: true,
      instruction: '分别优化每一张图片',
      total: 2,
      completed: 2,
      succeeded: 2,
      failed: 0,
      results: [
        {
          attachmentId: 'attachment-1',
          status: 'completed',
          media: [
            {
              id: 'media-local',
              type: 'image',
              path: 'C:\\private\\generated.png',
              url: 'data:image/png;base64,VERY_LARGE_PRIVATE_PAYLOAD',
              assetId: 'asset-local',
            },
            {
              id: 'media-remote',
              type: 'image',
              path: 'C:\\private\\remote.png',
              url: 'https://cdn.example.com/generated.png',
              assetId: 'asset-remote',
            },
          ],
        },
      ],
    };

    const local = serializeChatToolResult(compactChatToolResult('batch_image_operation', source));
    const provider = serializeChatToolResult(compactChatToolResultForProvider('batch_image_operation', source));

    expect(local).toContain('C:\\\\private\\\\generated.png');
    expect(provider).not.toContain('C:\\\\private');
    expect(provider).not.toContain('data:image');
    expect(provider).not.toContain('VERY_LARGE_PRIVATE_PAYLOAD');
    expect(provider).toContain('https://cdn.example.com/generated.png');
  });

  it('keeps independent variant media local while exposing only safe result metadata to the provider', () => {
    const source = {
      ok: true,
      operation: 'generate_image_variants',
      total: 2,
      completed: 2,
      succeeded: 2,
      failed: 0,
      results: [{
        variantIndex: 0,
        name: '方向 A',
        prompt: '独立方向 A',
        status: 'completed',
        media: [{
          id: 'variant-a',
          path: 'C:\\private\\variant-a.png',
          url: 'data:image/png;base64,PRIVATE',
          assetId: 'asset-a',
        }],
      }],
    };

    const local = serializeChatToolResult(compactChatToolResult('generate_image_variants', source));
    const provider = serializeChatToolResult(compactChatToolResultForProvider('generate_image_variants', source));
    expect(local).toContain('C:\\\\private\\\\variant-a.png');
    expect(provider).not.toContain('C:\\\\private');
    expect(provider).not.toContain('data:image');
    expect(provider).toContain('方向 A');
  });
});

it('omits the UI-only viewport thumbnail marker when rebuilding historical tool context',()=>{
  const stored={source:'rhino',viewportImageCount:2,rhinoStepPreview:{version:1,count:2}};
  for(const name of ['rhino_review_viewport','rhino_native_get_viewport_image']){
    expect(compactChatToolResultForProvider(name,stored)).toEqual({source:'rhino',viewportImageCount:2});
    expect(stored.rhinoStepPreview.count).toBe(2);
  }
});

it.each(['read_image', 'view_image'])('keeps %s history hashes and resolved paths local even in recovery excerpts', toolName => {
  const visible = { source: 'dsh-native', sourceInput: 'charts/chart.png', width: 400, height: 200 };
  const local = { ...visible, sourcePath: 'C:/private/charts/chart.png', sourceSha256: 'a'.repeat(64) };
  expect(compactChatToolResultForProvider(toolName, local)).toEqual(visible);
  expect(providerReceiptExcerpt({ toolName, resultJson: JSON.stringify(local) }, 1600)).toBe(JSON.stringify(visible));
  expect(local.sourcePath).toContain('private');
});

it('keeps media preview references local while preserving actual readback facts for the provider',()=>{
  const stored={source:'dsh-native',nativeTool:'read_media',operation:'media_read',coverage:{complete:true,visualCoverage:'sampled_frames'},
    frames:[{timestampSeconds:12}],mediaReadPreview:{version:1,indices:[0,2]}};
  const {mediaReadPreview: _marker,...facts}=stored;
  expect(compactChatToolResultForProvider('read_media',stored)).toEqual(facts);
  expect(compactChatToolResult('read_media',stored)).toEqual(stored);
  expect(stored.mediaReadPreview.indices).toEqual([0,2]);
});
