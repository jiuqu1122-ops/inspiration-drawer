import type React from 'react';
import {
  Box,
  Film,
  Music,
  Image as ImageIcon,
  Lightbulb,
  Layers,
  Layers2,
  Link,
  Palette,
  RefreshCw,
  Send,
  Type,
  Bot,
  type LucideIcon,
} from 'lucide-react';
import {
  getCanvasChatOffsetRight,
  toggleCanvasChatVisibility,
  useCanvasChatVisibility,
} from '../features/chat/runtime/canvasChatVisibility';
import { RoundedSelect, type RoundedSelectOption } from './RoundedSelect';

const CANVAS_SIDE_PRESET_MENU_WIDTH = 240;
const canvasToolPicker = {
  'data-no-drag': 'true',
  'data-canvas-edit-control': 'true',
  className: 'canvas-side-tool',
  chevronClassName: 'canvas-side-tool__chevron',
  menuClassName: 'canvas-tool-menu',
  optionClassName: 'canvas-tool-option',
  selectedOptionClassName: 'canvas-tool-option--selected',
  menuMinWidth: CANVAS_SIDE_PRESET_MENU_WIDTH,
  menuPlacement: 'left' as const,
};

function CanvasToolButton({ icon: Icon, children, ...props }: React.ComponentPropsWithoutRef<'button'> & { icon: LucideIcon }) {
  return (
    <button type="button" className="canvas-side-tool" {...props}>
      <Icon aria-hidden="true" />
      <span>{children}</span>
    </button>
  );
}
type CanvasToolbarProps = {
  toolbarRef: React.RefObject<HTMLDivElement | null>;
  top: string;
  right?: number;
  navigator: React.ReactNode;
  promptValue: string;
  promptOptions: RoundedSelectOption[];
  workflowValue: string;
  workflowOptions: RoundedSelectOption[];
  hasWorkflow: boolean;
  onAddImage: () => void;
  showThreeScene?: boolean;
  onCreateThreeScene: () => void;
  onAddFusion: () => void;
  onAddLayerOperation: () => void;
  onAddVideo: () => void;
  onAddMusic?: () => void;
  onAddFrameInterpolation: () => void;
  onAddEnhancement: (mediaType: 'image' | 'video') => void;
  onPromptChange: (value: string) => void;
  onWorkflowChange: (value: string) => void;
  onRunWorkflow: () => void | Promise<void>;
  onAddText: () => void;
  onOpenInspirationSpace: () => void | Promise<void>;
};

export function CanvasToolbar({
  toolbarRef,
  top,
  right = 16,
  navigator,
  promptValue,
  promptOptions,
  workflowValue,
  workflowOptions,
  hasWorkflow,
  onAddImage,
  showThreeScene = false,
  onCreateThreeScene,
  onAddFusion,
  onAddLayerOperation,
  onAddVideo,
  onAddMusic,
  onAddFrameInterpolation,
  onAddEnhancement,
  onPromptChange,
  onWorkflowChange,
  onRunWorkflow,
  onAddText,
  onOpenInspirationSpace,
}: CanvasToolbarProps) {
  const isAgentChatOpen = useCanvasChatVisibility();
  return (
    <div
      ref={toolbarRef}
      data-no-drag="true"
      data-canvas-toolbar="true"
      className="canvas-tools"
      data-canvas-chat-offset-base={right}
      style={{ top, right: getCanvasChatOffsetRight(right) }}
      onPointerDown={event => event.stopPropagation()}
      onMouseDown={event => event.stopPropagation()}
    >
      <div className="canvas-tools__rows" role="group" aria-label="画布工具">
        <div className="canvas-tools__group">
          {navigator}
        </div>
        <div className="canvas-tools__group">
          <CanvasToolButton icon={ImageIcon} title="新增 AI 生图节点" onClick={onAddImage}>图片</CanvasToolButton>
          {showThreeScene && <CanvasToolButton icon={Box} title="新增 3D 场景节点" onClick={onCreateThreeScene}>3D</CanvasToolButton>}
          <CanvasToolButton icon={Layers} title="新增 AI 溶图节点" onClick={onAddFusion}>溶图</CanvasToolButton>
          <CanvasToolButton icon={Layers2} title="图层拆分 / 交互编辑" aria-label="图层拆分 / 交互编辑" onClick={onAddLayerOperation}>图层</CanvasToolButton>
          <CanvasToolButton icon={Film} title="新增 AI 视频节点" onClick={onAddVideo}>视频</CanvasToolButton>
          {onAddMusic && <CanvasToolButton icon={Music} title="新增 AI 音乐节点" onClick={onAddMusic}>音乐</CanvasToolButton>}
          <CanvasToolButton icon={RefreshCw} title="新增视频补帧节点" onClick={onAddFrameInterpolation}>补帧</CanvasToolButton>
          <CanvasToolButton icon={ImageIcon} title="新增图片清晰度增强节点" onClick={() => onAddEnhancement('image')}>图增强</CanvasToolButton>
          <CanvasToolButton icon={Film} title="新增视频清晰度增强节点" onClick={() => onAddEnhancement('video')}>视增强</CanvasToolButton>
        </div>
        <div className="canvas-tools__group">
          <RoundedSelect
            {...canvasToolPicker}
            value={promptValue}
            options={promptOptions}
            onChange={onPromptChange}
            icon={<Palette aria-hidden="true" />}
            collapsedLabel="节点预设"
            expandedLabel="节点预设"
            title="选择节点预设"
          />
          <RoundedSelect
            {...canvasToolPicker}
            value={workflowValue}
            options={workflowOptions}
            onChange={onWorkflowChange}
            icon={<Link aria-hidden="true" />}
            collapsedLabel="工作流"
            expandedLabel="工作流"
            title="选择或保存工作流"
          />
          <CanvasToolButton icon={Send} title="运行选中的工作流模块" disabled={!hasWorkflow} onClick={() => void onRunWorkflow()}>运行工作流</CanvasToolButton>
        </div>
        <div className="canvas-tools__group">
          <CanvasToolButton icon={Type} title="添加文字卡片" onClick={onAddText}>文字</CanvasToolButton>
          <CanvasToolButton icon={Bot} title={isAgentChatOpen ? '关闭 Chat' : '打开 Chat'} aria-pressed={isAgentChatOpen} onClick={toggleCanvasChatVisibility}>Chat</CanvasToolButton>
          <CanvasToolButton icon={Lightbulb} title="打开灵感空间，浏览和分享节点预设、工作流与提示词" onClick={() => void onOpenInspirationSpace()}>灵感空间</CanvasToolButton>
        </div>
      </div>
    </div>
  );
}
