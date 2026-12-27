import { BufferItem } from '../types';
import type { ImagePolicy } from './appAgent/imageQuality/imageRuleCapsules';
import type { CanvasThreeSceneData } from './three/model/threeSceneTypes';
import type { AiModelCapabilities } from '../types/license';
import type { CanvasLayerOperation, CanvasLayerResult, LayerLink } from './canvas/layers/canvasLayerTypes';

export type CanvasWorkflowSlotAsset = {
  sourceItemId?: string;
  path?: string;
  url?: string;
  thumbnail?: string;
  originalUrl?: string;
  name?: string;
  updatedAt: number;
};

export type CanvasWorkflowSlotBinding = {
  slotId: string;
  assets: CanvasWorkflowSlotAsset[];
};

export type CanvasWorkflowRuntimeNodeSnapshot = {
  templateId: string;
  item?: Partial<BufferItem>;
  ai?: Partial<CanvasAiItemData>;
};

export type CanvasWorkflowRuntime = {
  /** Completed or definitively failed branches must not be resubmitted on resume. */
  settledBeforePause?: Record<string, 'success' | 'failed'>;
  nodeSnapshots?: Record<string, CanvasWorkflowRuntimeNodeSnapshot>;
  internalSlotBindings?: Record<string, CanvasWorkflowSlotBinding>;
  [key: string]: unknown;
};

export type CanvasGroup = {
  id: string;
  name: string;
};

export type CanvasChatBatchSlot = {
  batchId: string;
  sourceIndex: number;
  outputIndex: number;
  status: 'pending' | 'completed' | 'error' | 'cancelled';
};

export type CanvasImageItem = {
  id: string;
  item: BufferItem;
  x: number;
  y: number;
  width: number;
  height: number;
  /** Clockwise visual rotation for ordinary image nodes. */
  rotation?: 0 | 90 | 180 | 270;
  inputs?: string[];
  layerOperation?: CanvasLayerOperation;
  layerResult?: CanvasLayerResult;
  layerLink?: LayerLink;
  textMode?: 'agent' | 'plain';
  /** Opt-in structured context fan-out for text Agent nodes. */
  contextRouting?: 'auto';
  /** Stable template identity retained by instantiated workflow nodes. */
  workflowTemplateNodeId?: string;
  designAgentConfig?: DesignAgentConfig;
  ai?: CanvasAiItemData;
  /** Serializable source relation and SceneSpec for a Three.js composition node. */
  threeScene?: CanvasThreeSceneData;
  /** User-created canvas group. Kept separate from expanded workflow groups. */
  canvasGroup?: CanvasGroup;
  /** Stable slot used while a Chat batch progressively fills a canvas group. */
  chatBatchSlot?: CanvasChatBatchSlot;
  /** Origin metadata for a media node inserted from a completed normal Chat generation. */
  chatGeneratedMedia?: {
    mediaId: string;
    assetId?: string;
    mediaType: 'image' | 'video';
    prompt?: string;
    generatedAt: number;
  };
  workflowGroup?: unknown;
  /**
   * Runtime-only ordered assets for an expanded internal slot node. The
   * collapsed module persists the same data in workflowRuntime.
   */
  workflowSlotAssets?: CanvasWorkflowSlotAsset[];
  workflowBridge?: {
    type: 'reference-image';
    label?: string;
    externalInputTypes?: Array<'image' | 'text' | 'video' | 'audio'>;
    outputType?: 'image' | 'image[]' | 'text' | 'video' | 'video[]' | 'audio' | 'audio[]';
  };
};

/**
 * Optional industrial-design behaviour for an existing canvas text Agent node.
 * Keeping this separate from CanvasAiItemData preserves the legacy text-node
 * representation (`textMode: 'agent'` with no `ai` object).
 */
export interface DesignAgentConfig {
  agentRole?:
    | 'requirement_analyzer'
    | 'inspiration_analyzer'
    | 'design_strategist'
    | 'design_reviewer'
    | 'presentation_writer'
    | 'seedance_video_analyzer'
    | 'general';
  outputArtifactType?:
    | 'DesignBrief'
    | 'ResearchReport'
    | 'InspirationAnalysis'
    | 'DesignStrategy'
    | 'DesignReview'
    | 'PromptPackage'
    | 'SeedancePrompt'
    | 'Document';
  thinkingMode?: 'analysis' | 'generation' | 'review';
}

export type CanvasAiProvider = 'openai-compatible' | 'new-api' | 'xais-chat' | 'mikoto' | 'minimax' | 'bigmodel' | 'custom';
export type CanvasAiCredentialSource = 'wallet' | 'local';

export type CanvasAiModelCandidate = {
  source: CanvasAiCredentialSource;
  provider: CanvasAiProvider;
  /** Actual route model sent to the provider. */
  model: string;
  /** Stable public SKU used by UI, saved nodes and pricing. */
  canonicalModelId?: string;
  displayName?: string;
  providerChannelId?: string;
  /** Human-readable wallet channel name, used for channel-specific public labels. */
  providerChannelName?: string;
  capabilities?: string[];
  modelCapabilities?: AiModelCapabilities;
};

export type CanvasAiMediaType = 'image' | 'video';

export type NewApiImageProtocol =
  | 'chat_completions'
  | 'images_edits'
  | 'images_generations'
  | 'async_task';

export type CanvasAiItemType =
  | 'music-generator'
  | 'image-generator'
  | 'video-generator'
  | 'frame-interpolation'
  | 'image-enhancement'
  | 'video-enhancement'
  | 'generated-image'
  | 'generated-video'
  | 'workflow';

export type CanvasAiGeneratedOutput = {
  assetType?: 'image' | 'video' | 'audio';
  id: string;
  taskId?: string;
  clientRequestId?: string;
  mediaType?: CanvasAiMediaType;
  url?: string;
  sourceUrl?: string;
  path?: string;
  thumbnail?: string;
  name?: string;
  prompt?: string;
  status?: 'working' | 'success' | 'error' | 'recovery';
  /** A terminal receipt or an explicit stop must survive canvas reloads. */
  imageRecoveryClosed?: 'failed' | 'stopped';
  cacheStatus?: 'pending' | 'ready' | 'failed';
  /** Provider has delivered the image. Only the local download may be retried. */
  workflowDownloadPending?: boolean;
  error?: string;
  generatedAt?: number;
  width?: number;
  height?: number;
  nodeId?: string;
  nodeLabel?: string;
};

export type CanvasImageFusionConfig = {
  enabled: true;
  baseNodeId?: string | null;
  styleNodeId?: string | null;
  baseWeight?: number;
  styleWeight?: number;
};

export type CanvasRifeInterpolationEstimate = {
  durationSec?: number | null;
  width?: number | null;
  height?: number | null;
  fps?: number | null;
  frameCount?: number | null;
  outputFps?: number | null;
  outputFrameCount?: number | null;
  outputWidth?: number | null;
  outputHeight?: number | null;
  sampleFrames?: number | null;
  estimatedSecondsMin?: number | null;
  estimatedSecondsMax?: number | null;
};

export type CanvasRifeEngineProgress = {
  progressId?: string;
  stage?: string;
  label?: string;
  loaded?: number;
  total?: number;
  progress?: number;
};

export const hasHistoricalLocalMediaRoute = (ai?: Pick<CanvasAiItemData, 'credentialSource' | 'providerCandidates'> | null) => (
  ai?.credentialSource === 'local' || ai?.providerCandidates?.some(candidate => candidate.source === 'local') === true
);

export type CanvasAiItemData = {
  /** Pending music receipts are recovered by GET; never submit another paid POST. */
  musicClientRequestId?: string;
  musicChargedCredits?: string;
  imageClientRequestId?: string;
  imageExpectedOutputCount?: number;
  imageOutputMode?: 'single_asset' | 'multiple_assets';
  /** Intrinsic footer width in design pixels; independent of canvas zoom. */
  imageControlsWidth?: number;
  quality?: string;
  type: CanvasAiItemType;
  provider?: CanvasAiProvider;
  providerChannelId?: string;
  credentialSource?: CanvasAiCredentialSource;
  providerCandidates?: CanvasAiModelCandidate[];
  endpoint?: string;
  model?: string;
  imageProtocol?: NewApiImageProtocol;
  /** Explicit optional edit mask source; absent means the normal generation path. */
  maskImage?: string;
  prompt?: string;
  presetId?: string;
  presetLabel?: string;
  presetPrompt?: string;
  aspectRatio?: string;
  targetSize?: string;
  resolution?: string;
  sourceImageNodeId?: string | null;
  referenceImageNodeIds?: string[];
  referenceRoles?: Array<{
    nodeId: string;
    role: string;
  }>;
  /**
   * Enables the two-image BASE + STYLE_REF fusion editor while keeping the
   * ordinary image-generator provider/model/output pipeline.
   */
  imageFusion?: CanvasImageFusionConfig;
  /**
   * Optional field paths selected from structured upstream text-Agent JSON.
   * When omitted, or when parsing fails, the complete upstream text is used.
   */
  strategyBindings?: string[];
  toolHint?: string | null;
  skillMeta?: {
    skillId?: string;
    originalRequest?: string;
    fidelity?: 'L1' | 'L2' | 'L3' | 'L4';
    productCategory?: string;
    focus?: string[];
    [key: string]: unknown;
  };
  imagePolicy?: ImagePolicy;
  outputFormat?: string;
  count?: number;
  duration?: number;
  videoInputMode?: 'REF' | 'FLF';
  videoCfrMode?: 'auto' | '24' | '30' | 'off';
  interpolationRateMode?: 'multiplier' | 'target-fps';
  interpolationFactor?: number;
  interpolationTargetFps?: number;
  interpolationMode?: string;
  interpolationQuality?: string;
  interpolationKeepAudio?: boolean;
  interpolationEstimate?: CanvasRifeInterpolationEstimate;
  interpolationEstimateKey?: string;
  interpolationProgress?: CanvasRifeEngineProgress;
  enhancementEngine?: 'ai' | 'quick';
  quickEnhancementScale?: number;
  enhancementScale?: number;
  enhancementMode?: string;
  enhancementResizeMode?: string;
  enhancementKeepAudio?: boolean;
  enhancementEstimate?: CanvasRifeInterpolationEstimate;
  enhancementEstimateKey?: string;
  enhancementProgress?: CanvasRifeEngineProgress;
  status?: 'idle' | 'working' | 'success' | 'error' | 'recovery';
  error?: string;
  generatedAt?: number;
  outputs?: CanvasAiGeneratedOutput[];
  workflow?: unknown;
  /**
   * Per-module state. Legacy projects can still contain the old snapshot
   * array; all readers normalize that representation before use.
   */
  workflowRuntime?: CanvasWorkflowRuntime | CanvasWorkflowRuntimeNodeSnapshot[];
  workflowOutputMode?: 'final' | 'all';
};

export type CanvasResizeCorner = 'nw' | 'ne' | 'sw' | 'se';

export type CanvasSelectionBox = {
  startX: number;
  startY: number;
  currentX: number;
  currentY: number;
};

export type CanvasItemBox = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type CanvasFolderImportPrompt = {
  folderId?: string;
  folderName: string;
  count: number;
};

export const CANVAS_BASE_WIDTH = 3200;
export const CANVAS_BASE_HEIGHT = 2200;
export const CANVAS_GROW_CHUNK = 1400;
export const CANVAS_EDGE_AUTOSCROLL_MARGIN = 76;
export const CANVAS_EDGE_AUTOSCROLL_SPEED = 34;
export const CANVAS_MIN_SCALE = 0.08;
export const CANVAS_MAX_SCALE = 4;
export const CANVAS_MIN_IMAGE_WIDTH = 80;
export const CANVAS_MAX_IMAGE_WIDTH = 1200;
