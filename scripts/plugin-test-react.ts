import * as React from 'react';
import { createRoot } from 'react-dom/client';

// Only loaded in the sandboxed browser context used to exercise a generated panel.
Object.assign(window, { mountDrawerTestPanel(Panel: React.ComponentType<{ React: typeof React; openChatDraft: () => boolean }>) {
  const root = createRoot(document.getElementById('root')!, {
    onUncaughtError(error) { window.dispatchEvent(new ErrorEvent('error', { error, message: String(error) })); },
  });
  root.render(React.createElement(Panel, { React, openChatDraft: () => false }));
} });
