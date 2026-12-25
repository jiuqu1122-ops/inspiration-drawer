let activeAccount: string | null = null;

export function setChatAccountScope(key: string | null) {
  activeAccount = key || null;
}

export const getChatAccountScope = () => activeAccount;

export const chatAccountStorageKey = (key: string) =>
  activeAccount ? `${key}:account:${activeAccount}` : `${key}:signed-out`;
