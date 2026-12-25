import { describe, expect, it, vi } from 'vitest';
import { Fragment, type ReactElement } from 'react';
import { DrawerInteractionOverlays } from './DrawerInteractionOverlays';

const current = vi.hoisted(() => ({
  chatAccountKey: null as string | null,
  account: { enterprise: { selectedMemberId: null as string | null } },
}));
vi.mock('../../cloudAccountContext', () => ({ useCloudAccount: () => current }));
vi.mock('../../chat/components/ChatHost', () => ({ ChatHost: () => null }));

function chatTree(accountKey: string | null, member: string | null = null) {
  current.chatAccountKey = accountKey;
  current.account.enterprise.selectedMemberId = member;
  const tree = DrawerInteractionOverlays({
    scope: { orderedFolderEntries: [], folderMoveTargetEntries: [], canvasAgent: { settings: {} }, chatImageModelRuntimeOptions: [] },
    workbenchChat: { active: true } as Parameters<typeof DrawerInteractionOverlays>[0]['workbenchChat'],
    canvasItemsRef: { current: [] },
  });
  return tree.props.children[0] as ReactElement<{ children: ReactElement<{ variant: string }>[] }> | null;
}

describe('chat owner lifecycle', () => {
  it('unmounts desktop, embedded Rhino and canvas chat on logout, and remounts them on account change', () => {
    expect(chatTree(null)).toBeNull();
    const a = chatTree('a')!;
    expect(a.type).toBe(Fragment);
    expect(a.props.children.map(child => child.props.variant)).toEqual(['drawer', 'canvas']);
    const b = chatTree('b')!;
    expect(b.key).not.toBe(a.key);
    expect(chatTree(null)).toBeNull();
    expect(chatTree('a')!.key).toBe(a.key);
  });

  it('preserves the chat subtree when only the credit source changes', () => {
    const personal = chatTree('a')!;
    expect(chatTree('a', 'organization-1')!.key).toBe(personal.key);
    expect(chatTree('a', 'organization-2')!.key).toBe(personal.key);
  });
});
