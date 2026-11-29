import React from 'react';
import { createRoot } from 'react-dom/client';
import { mockIPC, mockWindows } from '@tauri-apps/api/mocks';
import { ChatView } from '../../../src/features/chat/components/ChatView';
import { useChatRuntime } from '../../../src/features/chat/runtime/useChatRuntime';
import { createDshTestTransport, DshTestChannel } from '../../../src/features/chat/runtime/testSupport/dshTestTransport';
import { DEFAULT_DESIGN_MEMORY_SETTINGS } from '../../../src/features/designMemory/types';

// Only storage, host IPC and the model are fixtures. The composer, approval UI, hook and router are real.
const fixture = window.projectFixture;
const conversations = new Map(), messages = new Map();
const scriptedCall = (id, args) => ({ content: '', toolCalls: [{ id, name: 'local_project', arguments: JSON.stringify(args) }] });
const transport = createDshTestTransport({
  forward(request, round) {
    const project = request.tools.find(t => t.function.name === 'local_project');
    if (!project?.function.parameters.properties.operation.enum.includes('run')) throw Error('Full bound project did not offer run');
    const user = request.messages.filter(m => m.role === 'user').at(-1);
    const create = String(user.content).includes('Create');
    if (create && round === 1) return scriptedCall('write-script', fixture.write);
    if (round === (create ? 2 : 1)) return scriptedCall('run-script', fixture.run);
    const last = request.messages.at(-1);
    const receipt = JSON.parse(last.content);
    if (last.tool_call_id !== 'run-script' || receipt.exitCode !== 0 || !receipt.stdout.includes('project-script-ok')) {
      throw Error('Expected the real script exit code and stdout');
    }
    return { content: 'Verified project-script-ok.', toolCalls: [] };
  },
  async fallback(command, args) {
    switch (command) {
      case 'chat_list_conversations': return [...conversations.values()];
      case 'chat_conversation_count': return conversations.size;
      case 'chat_upsert_conversation': conversations.set(args.conversation.id, structuredClone(args.conversation)); return args.conversation;
      case 'chat_upsert_message': messages.set(args.message.id, structuredClone(args.message)); return args.message;
      case 'chat_list_messages': return { messages: [...messages.values()], hasMore: false };
      case 'chat_upsert_tool_call': return args.call;
      case 'desktop_harness_project': return fixture.root;
      case 'desktop_harness_permission': return 'full';
      case 'desktop_harness_computer_available': return false;
      case 'github_skills_request': return [];
      case 'design_memory_get_settings': return DEFAULT_DESIGN_MEMORY_SETTINGS;
      case 'desktop_harness_capability':
        if (args.request.operation === 'mcp_tools') return [];
        if (args.request.operation !== 'approval_review') return null;
        return window.projectFixtureHost(command, args);
      case 'desktop_harness_local_tool': return window.projectFixtureHost(command, args);
      default: return null;
    }
  },
});
mockWindows('main');
mockIPC((command, args) => {
  if (command !== 'desktop_dsh_turn') return transport.invoke(command, args);
  const channel = new DshTestChannel(frame => args.events.onmessage(frame));
  return transport.invoke(command, { ...args, events: channel });
}, { shouldMockEvents: true });
function Fixture() {
  const runtime = useChatRuntime({ model: 'fixture', approvalMode: 'auto',
    executeTool: async () => { throw Error('A project command must use the local host'); } });
  return <ChatView runtime={runtime} variant="drawer" selectedItems={[]} onClose={() => {}}
    imageModel="" onImageModelChange={() => {}} imageAspectRatio="" onImageAspectRatioChange={() => {}}
    imageResolution="" onImageResolutionChange={() => {}} />;
}
createRoot(document.getElementById('root')).render(<Fixture />);
