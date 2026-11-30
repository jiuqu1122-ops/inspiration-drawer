import { invoke } from '@tauri-apps/api/core';

export const READ_GITHUB_FILES = 'read_github_files';

export const githubFilesTool = {
  type: 'function' as const,
  function: {
    name: READ_GITHUB_FILES,
    description: 'Read named files from public GitHub repositories directly, without web search. Use owner/repository and exact in-repo paths. Start with README.md and package.json in a single batch before reading entry points. Default ref HEAD uses the default branch. Each result contains the source URL and either UTF-8 content or a file-level error.',
    parameters: { type: 'object', additionalProperties: false, required: ['files'], properties: {
      files: { type: 'array', minItems: 1, maxItems: 8, items: {
        type: 'object', additionalProperties: false, required: ['repository', 'path'], properties: {
          repository: { type: 'string', minLength: 3, maxLength: 201, description: 'GitHub owner/repository without the URL prefix.' },
          path: { type: 'string', minLength: 1, maxLength: 512, description: 'Exact relative filename such as README.md or src/App.tsx.' },
          ref: { type: 'string', minLength: 1, maxLength: 100, description: 'Optional branch, tag or commit SHA.' },
        },
      } },
    } },
  },
};

export function readGitHubFiles(files: unknown) {
  return invoke<Record<string, unknown>>('desktop_harness_capability', { request: { operation: 'github_public_files', files } });
}
