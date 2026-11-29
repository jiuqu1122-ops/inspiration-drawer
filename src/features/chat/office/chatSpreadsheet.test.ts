import { describe, expect, it, vi } from 'vitest';
import { routeChatToolCall } from '../tools/chatToolRouter';
import { createInspirationChatToolExecutor } from '../tools/inspirationChatToolExecutor';
import inventory from './fixtures/stock-replenishment.json';
import assessments from './fixtures/assessment-summary.json';

const context = { userText: '生成 Excel 表格', conversationId: 'xlsx-fixture', messageId: 'test', recentMessages: [] };

describe('create_file XLSX JSON → router → native request', () => {
  it.each([inventory, assessments])('preserves the scalar and tagged cells in $fileName', async fixture => {
    let wireRequest = '';
    const executor = createInspirationChatToolExecutor({
      executeExistingTool: vi.fn(), generateMedia: vi.fn(), listWorkflowDescriptors: () => [], searchWeb: vi.fn(),
      createFile: async request => { wireRequest = JSON.stringify({ request }); return { files: [] }; },
    });
    await routeChatToolCall({ name: 'create_file', args: JSON.parse(JSON.stringify(fixture)), context, executor, approved: true });
    expect(JSON.parse(wireRequest)).toEqual({ request: { ...fixture, conversationId: context.conversationId } });
  });
});
