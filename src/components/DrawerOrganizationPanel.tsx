import React from 'react';

export type DrawerClassificationView = 'folders' | 'ai';

type DrawerOrganizationPanelProps = {
  classificationView: DrawerClassificationView;
  onChange: (view: DrawerClassificationView) => void;
  onResetLabel: () => void;
  onToast: (message: string) => void;
};

export const DrawerOrganizationPanel = React.memo(function DrawerOrganizationPanel({
  classificationView,
  onChange,
  onResetLabel,
  onToast,
}: DrawerOrganizationPanelProps) {
  const selectView = (view: DrawerClassificationView) => {
    onChange(view);
    onResetLabel();
    onToast(view === 'ai' ? '已开启 AI 分类视图，原文件夹保持不变' : '已切回原文件夹分类');
  };

  return (
    <div data-drawer-organization-panel="true" className="workbench-settings__row">
      <div><h4>素材分类</h4><p>按文件夹浏览，或使用 AI 识别出的标签筛选素材。</p></div>
      <div className="workbench-settings__choices" role="group" aria-label="素材分类">
        <button
          type="button"
          aria-pressed={classificationView === 'folders'}
          onClick={() => selectView('folders')}
        >
          文件夹
        </button>
        <button
          type="button"
          aria-pressed={classificationView === 'ai'}
          onClick={() => selectView('ai')}
        >
          AI 分类
        </button>
      </div>
    </div>
  );
});
