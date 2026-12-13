export const INSPECT_UI_REFERENCE = 'inspect_ui_reference';

export const uiReferenceTool = {
  type: 'function' as const,
  function: {
    name: INSPECT_UI_REFERENCE,
    description: 'Inspect the rendered layout of a public website the user provided as a design reference in this conversation.',
    parameters: {
      type: 'object', additionalProperties: false, required: ['referenceUrl'],
      properties: {
        referenceUrl: { type: 'string', maxLength: 2048, description: 'Use https:// for a bare domain.' },
      },
    },
  },
};
