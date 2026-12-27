const notes = import.meta.glob<string>('../../docs/releases/[0-9]*.md', {
  query: '?raw', import: 'default', eager: true,
});

export const releaseNotesFor = (version: string) => notes[`../../docs/releases/${version}.md`];
export const releaseVersions = Object.keys(notes)
  .map(path => path.split('/').pop()!.replace(/\.md$/, ''))
  .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
