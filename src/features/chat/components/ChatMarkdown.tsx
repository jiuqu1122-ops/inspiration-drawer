import { ReplyFileLink } from './ModelFileLink';
import { ChatReplyImage } from './ChatReplyImage';
import { ChatRhinoModelPreview } from './ChatRhinoModelPreview';
import type { ChatGeneratedMedia } from '../model/chatTypes';
import { replyPathFromLink, remarkReplyFileLinks, type ReplyFile } from './chatModelFileLinks';
import { htmlCodeArtifactId, isHtmlLanguage, type ChatHtmlArtifact } from '../html/chatHtmlArtifacts';
import { CodeXml, PanelsTopLeft } from 'lucide-react';
import { ChatCopyButton } from './ChatCopyButton';
import { ChatSvgPreview } from './ChatSvgPreview';
import { svgCodePreview } from '../tools/chatSvgTool';
import { useChatLinkNavigation } from './chatLinkNavigation';
import { isValidElement, memo, useCallback, useMemo, useState, type ComponentProps, type ReactNode } from 'react';
import ReactMarkdown, { type ExtraProps } from 'react-markdown';
import remarkBreaks from 'remark-breaks';
import remarkGfm from 'remark-gfm';

const getNodeText = (node: ReactNode): string => {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(getNodeText).join('');
  if (isValidElement<{ children?: ReactNode }>(node)) return getNodeText(node.props.children);
  return '';
};

function MarkdownCodeBlock({ children, onPreview }: { children?: ReactNode; onPreview?: () => void }) {
  const code = getNodeText(children).replace(/\n$/, '');
  const child = isValidElement<{ className?: string }>(children) ? children : null;
  const language = child?.props.className?.match(/language-([^\s]+)/)?.[1] || '代码';
  const svg = useMemo(() => svgCodePreview(language, code), [language, code]);
  const [failedUrl, setFailedUrl] = useState<string>();
  const [sourceVisible, setSourceVisible] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const close = useCallback(() => setExpanded(false), []);
  const preview = svg?.url !== failedUrl ? svg?.url : undefined;
  const notice = svg?.notice ?? (svg?.url && !preview ? 'SVG 图片加载失败，请检查源码格式。' : undefined);

  return (
    <div className="chat-markdown__code-block">
      <div className="chat-markdown__code-head">
        <span>{language}</span>
        <div className="chat-markdown__code-actions">
          {preview && <div className="chat-markdown__svg-modes" role="group" aria-label="SVG 显示方式">
            <button type="button" aria-pressed={!sourceVisible} onClick={() => setSourceVisible(false)}><PanelsTopLeft size={12} />预览</button>
            <button type="button" aria-pressed={sourceVisible} onClick={() => setSourceVisible(true)}><CodeXml size={12} />代码</button>
          </div>}
          {isHtmlLanguage(language) && onPreview && <button type="button" onClick={onPreview} aria-label="预览 HTML"><PanelsTopLeft size={12} />预览</button>}
          <ChatCopyButton text={code} kind="code" />
        </div>
      </div>
      {notice && <div className="chat-markdown__svg-notice" role="status">{notice}</div>}
      {preview && !sourceVisible ? (
        <button type="button" className="chat-markdown__svg" aria-label="放大预览 SVG" title="放大预览 SVG" onClick={() => setExpanded(true)}>
          <img key={preview} src={preview} alt="SVG 矢量图" loading="lazy" onError={() => setFailedUrl(preview)} />
        </button>
      ) : <pre>{children}</pre>}
      {expanded && preview && <ChatSvgPreview source={code} url={preview} onClose={close} />}
    </div>
  );
}

const isSafeExternalUrl = (value?: string) => {
  if (!value) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
};

export const ChatMarkdown = memo(function ChatMarkdown({ content, messageId = '', onPreviewHtml, localDocument, conversationId, requestId, filePaths = [], files, htmlArtifacts, onPreviewMedia, previewedImages }: {
  requestId?: string; files?: ReplyFile[]; htmlArtifacts?: ChatHtmlArtifact[];
  previewedImages?: ReadonlySet<string>;
  content: string; messageId?: string; onPreviewHtml?: (id: string) => void; localDocument?: boolean;
  conversationId?: string; filePaths?: string[]; onPreviewMedia?: (media: ChatGeneratedMedia, related?: ChatGeneratedMedia[]) => void;
}) {
  const openLink = useChatLinkNavigation();
  const pre = useCallback(({ children, node }: ComponentProps<'pre'> & ExtraProps) => (
    <MarkdownCodeBlock onPreview={onPreviewHtml ? () => onPreviewHtml(htmlCodeArtifactId(messageId, node?.position?.start.offset || 0)) : undefined}>
      {children}
    </MarkdownCodeBlock>
  ), [messageId, onPreviewHtml]);
  const paragraph = useCallback(({ node, children }: ComponentProps<'p'> & ExtraProps) => {
    const path = node?.properties.dataRhinoPreview;
    return conversationId && typeof path === 'string'
      ? <ChatRhinoModelPreview key={conversationId + path} path={path} conversationId={conversationId} onPreview={onPreviewMedia} />
      : <p>{children}</p>;
  }, [conversationId, onPreviewMedia]);
  const previewFor = useCallback((path: string) => {
    const artifact = onPreviewHtml && /\.html?$/i.test(path)
      && htmlArtifacts?.find(item => item.messageId === messageId && item.file?.path === path);
    return artifact ? () => onPreviewHtml(artifact.id) : undefined;
  }, [htmlArtifacts, messageId, onPreviewHtml]);
  const image = useCallback(({ src, alt = '' }: ComponentProps<'img'>) => {
    const local = typeof src === 'string' && replyPathFromLink(src);
    if (!localDocument && messageId && conversationId && local && !local.model) {
      // Some models use image Markdown for an interactive HTML "preview".
      // Never send HTML to the image decoder or render it in the host document.
      if (/\.html?$/i.test(local.path) || previewedImages?.has(local.path)) return <ReplyFileLink path={local.path} href={String(src)}
        model={false} conversationId={conversationId} requestId={requestId} onPreviewHtml={previewFor(local.path)}>
        {alt || local.path.split(/[\\/]/).pop()}
      </ReplyFileLink>;
      return <ChatReplyImage key={JSON.stringify([conversationId, messageId, local.path])}
        src={String(src)} path={local.path} messageId={messageId} conversationId={conversationId}
        alt={alt} requestId={requestId} onPreview={onPreviewMedia} />;
    }
    return !localDocument && typeof src === 'string' && isSafeExternalUrl(src)
      ? <img src={src} alt={alt} loading="lazy" referrerPolicy="no-referrer" />
      : alt ? <span>{alt}</span> : null;
  }, [localDocument, messageId, conversationId, requestId, onPreviewMedia, previewFor, previewedImages]);
  return (
    <div className="chat-markdown">
      <ReactMarkdown
        remarkPlugins={messageId && !localDocument ? [remarkGfm, remarkBreaks, [remarkReplyFileLinks, conversationId ? { excludeRhinoPreviews: filePaths, files } : undefined]] : [remarkGfm, remarkBreaks]}
        skipHtml
        components={{
          p: paragraph,
          img: image,
          a: ({ href, children }) => {
            const local = messageId && !localDocument && replyPathFromLink(href);
            if (local && (local.model || conversationId)) {
              return <ReplyFileLink href={href!} path={local.path} model={local.model} conversationId={conversationId}
                requestId={requestId} onPreviewHtml={previewFor(local.path)}>{children}</ReplyFileLink>;
            }
            return isSafeExternalUrl(href) ? (
            <a
              href={href}
              rel="noreferrer noopener"
              title={href}
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                openLink(href!);
              }}
            >
              {children}
            </a>
          ) : <span className="chat-markdown__unsafe-link">{children}</span>;
          },
          pre,
          code: ({ className, children }) => (
            <code className={['chat-markdown__code', className].filter(Boolean).join(' ')}>{children}</code>
          ),
          table: ({ children }) => (
            <div className="chat-markdown__table-wrap" role="region" aria-label="回复表格" tabIndex={0}>
              <table>{children}</table>
            </div>
          ),
          th: ({ children, style, align }) => <th scope="col" style={{ ...style, textAlign: align && align !== 'char' ? align : style?.textAlign }}>{children}</th>,
        }}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
});
