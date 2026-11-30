import { invoke } from '@tauri-apps/api/core';
import type { DesktopPet } from './desktopPetTypes';

export const petSelectionKey = 'drawer_desktop_pet_selection';
export const personalPetsChanged = 'drawer-personal-pets-changed';
export const personalPetPrefix = 'personal:';
type SavedPet = DesktopPet & { provider: string };

async function withPets<T>(mode: IDBTransactionMode, operation: (tx: IDBTransaction) => IDBRequest<T>): Promise<T> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open('drawer-personal-pets', 1);
    open.onupgradeneeded = () => {
      open.result.createObjectStore('pets', { keyPath: 'provider' });
      open.result.createObjectStore('options', { keyPath: 'value' });
    };
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(['pets', 'options'], mode);
      const request = operation(tx);
      tx.oncomplete = () => resolve(request.result);
      tx.onabort = () => reject(tx.error ?? new Error('桌宠保存失败'));
      tx.onerror = () => reject(tx.error);
    });
  } finally { db.close(); }
}

export async function personalPetOptions() {
  return withPets<{ value: string; label: string }[]>('readonly', tx => tx.objectStore('options').getAll());
}

export async function readPersonalPet(provider: string): Promise<SavedPet> {
  const pet = await withPets<SavedPet | undefined>('readonly', tx => tx.objectStore('pets').get(provider));
  if (!pet) throw new Error('找不到已保存的桌宠');
  return pet;
}

export async function saveAndShowPersonalPet(label: string, url: string, id: string, reactions: Pick<DesktopPet, 'tap' | 'drag' | 'typing'> = {}) {
  const provider = personalPetPrefix + id;
  const pet: SavedPet = { provider, label, width: 144, height: 144, ...reactions, idle: { url, frames: 1, columns: 1, fps: 1 } };
  await withPets('readwrite', tx => {
    tx.objectStore('options').put({ value: provider, label });
    return tx.objectStore('pets').put(pet);
  });
  window.dispatchEvent(new Event(personalPetsChanged));
  try {
    await invoke('desktop_pet_show', { pet });
  } catch {
    return { label, saved: true, shown: false, message: '桌宠已保存。可以在设置 → 桌宠中选择并显示。' };
  }
  localStorage.setItem(petSelectionKey, provider);
  window.dispatchEvent(new Event(personalPetsChanged));
  return { label, saved: true, shown: true };
}
