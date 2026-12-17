import { ReplyFileLink } from './ModelFileLink';
import { ChatReplyImage } from './ChatReplyImage';
import { ChatRhinoModelPreview } from './ChatRhinoModelPreview';
import type { ChatGeneratedMedia } from '../model/chatTypes';
import { replyPathFromLink, remarkReplyFileLinks, type ReplyFile } from './chatModelFileLinks';
import { htmlCodeArtifactId, isHtmlLanguage, type ChatHtmlArtifact } from '../html/chatHtmlArtifacts';
import { Check, Copy, PanelsTopLeft } from 'lucide-react';
import { useChatLinkNavigation } from './chatLinkNavigation';
import { isValidElement, memo, useCallback, useState, type ComponentProps, type ReactNode } from 'react';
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
  const [copied, setCopied] = useState(false);
  const code = getNodeText(children).replace(/\n$/, '');
  const child = isValidElement<{ className?: string }>(children) ? children : null;
  const language = child?.props.className?.match(/language-([^\s]+)/)?.[1] || '代码';

  const copy = async () => {
    if (!code) return;
    await navigator.clipboard.writeText(code).catch(() => {});
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1200);
  };

  return (
    <div className="chat-markdown__code-block">
      <div className="chat-markdown__code-head">
        <span>{language}</span>
        <div className="chat-markdown__code-actions">
          {isHtmlLanguage(language) && onPreview && <button type="button" onClick={onPreview} aria-label="预览 HTML"><PanelsTopLeft size={12} />预览</button>}
          <button type="button" onClick={() => void copy()} aria-label="复制代码">
            {copied ? <Check size={11} /> : <Copy size={11} />}
            {copied ? '已复制' : '复制'}
          </button>
        </div>
      </div>
      <pre>{children}</pre>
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

export const ChatMarkdown = memo(function ChatMarkdown({ content, messageId = '', onPreviewHtml, localDocument, conversationId, requestId, filePaths = [], files, htmlArtifacts, onPreviewMedia }: {
  requestId?: string; files?: ReplyFile[]; htmlArtifacts?: ChatHtmlArtifact[];
  content: string; messageId?: string; onPreviewHtml?: (id: string) => void; localDocument?: boolean;
  conversationId?: string; filePaths?: string[]; onPreviewMedia?: (media: ChatGeneratedMedia, related?: ChatGeneratedMedia[]) => void;
}) {
  const openLink = useChatLinkNavigation();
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
      if (/\.html?$/i.test(local.path)) return <ReplyFileLink path={local.path} href={String(src)}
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
  }, [localDocument, messageId, conversationId, requestId, onPreviewMedia, previewFor]);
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
          pre: ({ children, node }) => <MarkdownCodeBlock onPreview={onPreviewHtml ? () => onPreviewHtml(htmlCodeArtifactId(messageId, node?.position?.start.offset || 0)) : undefined}>{children}</MarkdownCodeBlock>,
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
