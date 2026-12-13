import { Component, type ReactNode } from 'react';
import { recordReactRenderError } from '../../utils/rendererDiagnostics';

export class AppRenderBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: unknown) {
    recordReactRenderError(error);
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <main className="fixed inset-0 z-50 grid place-items-center overflow-auto bg-neutral-900 p-6 text-neutral-100 pointer-events-auto">
        <section role="alert" className="max-w-md">
          <h1 className="mb-2 text-lg font-semibold">当前界面无法显示</h1>
          <p>请重新加载界面。返回后先查看任务记录，确认刚才的操作是否已完成。</p>
          <button type="button" className="mt-4 rounded border px-4 py-2" onClick={() => window.location.reload()}>重新加载界面</button>
        </section>
      </main>
    );
  }
}
