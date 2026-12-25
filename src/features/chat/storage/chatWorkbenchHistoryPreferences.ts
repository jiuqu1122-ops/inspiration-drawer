import { useSyncExternalStore } from 'react';
import { chatAccountStorageKey } from './chatAccountScope';

const storageKey = 'drawer_chat_workbench_history';
export type HistorySection = 'projects' | 'recent' | 'pinned';
export type HistoryPreferences = {
  pinned: string[];
  projects: string[];
  pinnedProjects: string[];
  projectSections: Record<string, string>;
  assignment: Record<string, string>;
  projectFolders: Record<string, string>;
  sections: string[];
  sectionAssignment: Record<string, string>;
  unread: string[];
  manualOrder: Record<string, string[]>;
  recentOrder: 'updated' | 'created';
  projectOrder: 'updated' | 'manual';
  hidden: HistorySection[];
};

const defaults: HistoryPreferences = {
  pinned: [], projects: [], pinnedProjects: [], projectSections: {}, assignment: {}, projectFolders: {}, sections: [], sectionAssignment: {},
  unread: [], manualOrder: {}, recentOrder: 'updated', projectOrder: 'updated', hidden: [],
};
const listeners = new Set<() => void>();
const preferences = new Map<string, HistoryPreferences>();

export function readChatHistoryPreferences(): HistoryPreferences {
  const key = chatAccountStorageKey(storageKey);
  const cached = preferences.get(key);
  if (cached) return cached;
  let value = defaults;
  try {
    const saved = JSON.parse(localStorage.getItem(key) || 'null');
    if (saved && Array.isArray(saved.pinned) && Array.isArray(saved.projects) && saved.assignment) {
      value = { ...defaults, ...saved };
    }
  } catch { /* Start with defaults when preferences are unavailable. */ }
  preferences.set(key, value);
  return value;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useChatHistoryPreferences() {
  return useSyncExternalStore(subscribe, readChatHistoryPreferences, () => defaults);
}

export function updateChatHistoryPreferences(update: (current: HistoryPreferences) => HistoryPreferences) {
  const key = chatAccountStorageKey(storageKey);
  const value = update(readChatHistoryPreferences());
  preferences.set(key, value);
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* Retain the preference for this window. */ }
  listeners.forEach(listener => listener());
}

export function addChatProject(name: string, folder?: string) {
  updateChatHistoryPreferences(current => {
    if (current.projects.some(project => project.toLocaleLowerCase() === name.toLocaleLowerCase())) {
      throw new Error('这个名称已存在。');
    }
    return {
      ...current, projects: [...current.projects, name],
      projectFolders: folder ? { ...current.projectFolders, [name]: folder } : current.projectFolders,
      hidden: current.hidden.filter(section => section !== 'projects'),
    };
  });
}

export function changeChatProjectSection(current: HistoryPreferences, project: string, section: string): HistoryPreferences {
  const projectSections = { ...current.projectSections, [project]: section };
  if (!section) delete projectSections[project];
  return { ...current, projectSections };
}

export function editChatProject(current: HistoryPreferences, project: string, name: string, folder: string): HistoryPreferences {
  if (current.projects.some(existing => existing !== project && existing.toLocaleLowerCase() === name.toLocaleLowerCase())) {
    throw new Error('这个名称已存在。');
  }
  const renameKey = <T,>(values: Record<string, T>) => Object.fromEntries(
    Object.entries(values).map(([key, value]) => [key === project ? name : key, value]),
  );
  const renameValue = (value: string) => value === project ? name : value;
  const projectFolders = renameKey(current.projectFolders);
  delete projectFolders[name];
  return {
    ...current,
    projects: current.projects.map(renameValue),
    pinnedProjects: current.pinnedProjects.map(renameValue),
    projectSections: renameKey(current.projectSections),
    manualOrder: renameKey(current.manualOrder),
    projectFolders: folder ? { ...projectFolders, [name]: folder } : projectFolders,
    assignment: Object.fromEntries(Object.entries(current.assignment).map(([id, value]) => [id, renameValue(value)])),
  };
}

export function removeChatProject(current: HistoryPreferences, project: string): HistoryPreferences {
  const projectFolders = { ...current.projectFolders };
  const projectSections = { ...current.projectSections };
  const manualOrder = { ...current.manualOrder };
  delete projectFolders[project];
  delete projectSections[project];
  delete manualOrder[project];
  return {
    ...current, projectFolders, projectSections, manualOrder,
    projects: current.projects.filter(name => name !== project),
    pinnedProjects: current.pinnedProjects.filter(name => name !== project),
    assignment: Object.fromEntries(Object.entries(current.assignment).filter(([, name]) => name !== project)),
    hidden: current.hidden.filter(section => section !== 'recent'),
  };
}

export function assignChatProject(current: HistoryPreferences, id: string, project: string): HistoryPreferences {
  const assignment = { ...current.assignment };
  const sectionAssignment = { ...current.sectionAssignment };
  if (project) {
    assignment[id] = project;
    delete sectionAssignment[id];
  } else delete assignment[id];
  return {
    ...current, assignment, sectionAssignment,
    hidden: project ? current.hidden.filter(section => section !== 'projects') : current.hidden,
  };
}
