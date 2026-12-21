import { expect, it } from 'vitest';
import { RHINO_MODELING_SKILL_RESOURCE_TOOL } from '../../rhino/rhinoProductModelingKnowledge';
import { initialToolNames } from './turnToolLoading';

it('preloads the available Rhino modeling tools without eagerly activating Grasshopper', () => {
  const needs = {
    text: '用犀牛按参考图建模', prior: { names: new Set<string>() }, attachments: true,
    office: false, project: false, rhino: true, blender: false, model: false,
  };
  const core = [
    'search_tools', 'rhino_native_get_context', 'rhino_native_list_objects', RHINO_MODELING_SKILL_RESOURCE_TOOL,
    'rhino_native_run_python', 'rhino_native_run_csharp', 'rhino_native_run_command',
    'rhino_native_get_viewport_image', 'rhino_assess_reference_view',
  ];
  const available = new Set([...core, 'rhino_native_g1_search_components', 'rhino_native_g2_apply_graph']);
  expect(new Set(initialToolNames(needs, available))).toEqual(new Set(core));
  const inspection = core.slice(0, 3);
  expect(initialToolNames(needs, new Set(inspection))).toEqual(inspection);
});
