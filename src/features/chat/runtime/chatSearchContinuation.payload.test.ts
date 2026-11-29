import { afterEach, describe, expect, it, vi } from 'vitest';
const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
import { requestChatCompletion } from './chatStream';
import { buildChatSearchContinuation, buildSearchSynthesisRecoveryTools } from './chatSearchContinuation';
import { getChatFileCreationTurn } from './chatFileCreationPolicy';
import { getChatToolDefinitions } from '../tools/chatToolDefinitions';
import { compactChatToolResultForProvider } from '../tools/chatToolResult';
import { getGeneratedFilesFromToolCall, type ChatToolCall } from '../model/chatTypes';
afterEach(() => vi.restoreAllMocks());
describe('search result to PPT request at the real provider IPC boundary (synthetic only)', () => {
  it('preserves successful search protocol first, then genuinely changes empty recovery to nonstream file creation', async () => {
    invoke.mockReset();
    const searchPair = { role: 'assistant', content: null, tool_calls: [{ id: 'search-synthetic', type: 'function', function: { name: 'web_search', arguments: '{"query":"synthetic product specifications"}' } }] };
    const document = { title: 'Fixture manual', url: 'https://manufacturer.example/manual.pdf' };
    const searchResult = compactChatToolResultForProvider('web_search', {
      query: 'synthetic product specifications', provider: 'fixture', results: [
        { title: 'Synthetic manufacturer specifications', url: 'https://manufacturer.example/spec',
          content: 'Fixture only: 400 mm diameter.', readStatus: 'read', readNote: 'selected_excerpt' },
        { title: 'Synthetic manual listing', url: 'https://manufacturer.example/index',
          snippet: 'Manual download', readStatus: 'discovery_only', readNote: 'document_links_only', documentLinks: [document] },
        { title: 'Unrelated index hit', url: 'https://manufacturer.example/unrelated',
          readStatus: 'discovery_only', readNote: 'no_query_overlap' },
      ],
    });
    const providerMessages = [{ role: 'system', content: 'synthetic app guard' },
      { role: 'user', content: '做一份方向盘设计调研PPT' }, searchPair,
      { role: 'tool', tool_call_id: 'search-synthetic', content: JSON.stringify(searchResult) }];
    const tools = getChatToolDefinitions('做一份方向盘设计调研PPT', false);
    invoke.mockResolvedValueOnce({ requestId: 'first', content: '', reasoning: 'fixture reasoning only', toolCalls: [], finishReason: 'stop' });
    const first = await requestChatCompletion({ requestId: 'first', messages: buildChatSearchContinuation(providerMessages), tools, stream: true, acknowledgeResult: false });
    expect(first.content).toBe('');
    const firstWire = JSON.parse(JSON.stringify(invoke.mock.calls[0][1])).request;
    expect(firstWire.messages).toContainEqual(searchPair);
    const firstTool = firstWire.messages.find((message: { role: string; tool_call_id?: string }) => message.role === 'tool' && message.tool_call_id === 'search-synthetic');
    expect(JSON.parse(firstTool.content).results).toMatchObject([
      { readStatus: 'read', readNote: 'selected_excerpt', content: 'Fixture only: 400 mm diameter.' },
      { readStatus: 'discovery_only', readNote: 'document_links_only', leadOnly: true, documentLinks: [document] },
    ]);
    invoke.mockResolvedValueOnce({ requestId: 'recovery', content: '', toolCalls: [{ id: 'file-synthetic', name: 'create_file', arguments: JSON.stringify({ fileName: 'fixture.pptx', format: 'pptx', presentation: { title: 'Synthetic research', slides: [{ title: 'Specifications', bullets: ['Fixture diameter: 400 mm'] }] } }) }] });
    const recoveryTools = buildSearchSynthesisRecoveryTools(tools, true);
    const recovered = await requestChatCompletion({ requestId: 'recovery', messages: buildChatSearchContinuation(providerMessages, true), tools: recoveryTools, stream: false,
      toolChoice: { type: 'function', function: { name: 'create_file' } }, acknowledgeResult: false });
    const wire = JSON.parse(JSON.stringify(invoke.mock.calls[1][1])).request;
    expect(wire.stream).toBe(false); expect(wire.tools.map((tool: { function: { name: string } }) => tool.function.name)).toEqual(['create_file']);
    expect(wire.toolChoice.function.name).toBe('create_file');
    const recoveredEvidence = wire.messages.find((message: { content: unknown }) => String(message.content).startsWith('程序提供的联网检索参考资料'));
    const records = JSON.parse(recoveredEvidence.content.split('\n')[1]);
    expect(records).toMatchObject([
      { url: 'https://manufacturer.example/spec', readStatus: 'read', content: 'Fixture only: 400 mm diameter.' },
      { url: 'https://manufacturer.example/index', readStatus: 'discovery_only', leadOnly: true, documentLinks: [document] },
    ]);
    expect(records[1]).not.toHaveProperty('content');
    expect(wire.messages.filter((message: { role: string }) => message.role === 'tool')).toHaveLength(0);
    const fileResult = { files: [{ id: 'saved-file', format: 'pptx', name: 'fixture.pptx', path: 'C:/fixture/fixture.pptx', slideCount: 1 }] };
    const call = recovered.toolCalls[0];
    const history = [...providerMessages, { role: 'assistant', tool_calls: [{ id: call.id, function: { name: call.name, arguments: call.arguments } }] },
      { role: 'tool', tool_call_id: call.id, content: JSON.stringify(fileResult) }];
    expect(getChatFileCreationTurn(history).completed).toBe(true);
    const files = getGeneratedFilesFromToolCall({ id: call.id, toolName: call.name, status: 'completed', resultJson: JSON.stringify(fileResult) } as ChatToolCall);
    expect(files[0]).toMatchObject({ format: 'pptx', slideCount: 1 });
    expect(invoke).toHaveBeenCalledTimes(2); // no repeated search, paid image or native file action executed
    expect(invoke.mock.calls.every(([command]) => command === 'agent_openai_chat')).toBe(true);
  });
});
