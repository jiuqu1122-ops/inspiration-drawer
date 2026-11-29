import { resolve } from 'node:path';
import { renderAgentInstructions } from '@deepseek-ai/dsh-agent-instructions';
import { handleProjectSearch } from './project-search.mjs';

// Opt-in preview only. Do not walk up to user/global instructions or append a
// hidden system message: sending extra context would change paid prompt usage.
export async function handleInstructions(req, context) {
  if (req.operation !== 'project_instructions_preview' || Object.keys(req).some(k => !['id','operation','root','conversationId'].includes(k))) throw new Error('无效的项目说明请求');
  const { content, truncated } = await handleProjectSearch({operation:'project_search', conversationId:req.conversationId, root:req.root, mode:'read', path:'AGENTS.md'}, context);
  const spec = {absolutePath:resolve(req.root,'AGENTS.md'), displayPath:'AGENTS.md', content};
  const rendered = renderAgentInstructions([spec], {maxBytes:16_384});
  return { file:'AGENTS.md', text:rendered.text, truncated:truncated || rendered.truncated.length > 0 || rendered.omitted.length > 0 };
}
