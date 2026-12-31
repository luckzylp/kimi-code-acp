/**
 * Tool-result content conversion shared by live tool cards and replay.
 *
 * Engine tool output is either a plain string or a list of content parts
 * (text plus media references). ACP carries them as content blocks: text as
 * text, images as inline `image` blocks when the session's media store can
 * resolve them, and remote media as a resource link. A part the adapter
 * cannot resolve still leaves a readable placeholder instead of raw JSON.
 */
import type { ToolCallContent } from '@agentclientprotocol/sdk/unstable';

/** One inline image, base64-encoded, as ACP's `image` content block carries it. */
export interface AcpImage {
  readonly mimeType: string;
  readonly data: string;
}

export type ResultPart =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image_url'; readonly imageUrl: { readonly url: string; readonly name?: string } }
  | { readonly type: 'video_url'; readonly videoUrl: { readonly url: string } }
  | { readonly type: 'audio_url'; readonly audioUrl: { readonly url: string } };

const MEDIA_OPEN_TAG = /^<(?:image|video|audio|mcp_tool_result)\b[^>]*>$/;
const MEDIA_CLOSE_TAG = /^<\/(?:image|video|audio|mcp_tool_result)>$/;

function mediaUrl(part: ResultPart | undefined): string | undefined {
  if (part?.type === 'image_url') return part.imageUrl.url;
  if (part?.type === 'video_url') return part.videoUrl.url;
  return part?.type === 'audio_url' ? part.audioUrl.url : undefined;
}

export function isResultParts(output: unknown): output is readonly ResultPart[] {
  return (
    Array.isArray(output) &&
    output.every((part: unknown) => {
      const { type, text, imageUrl, videoUrl, audioUrl } = (part ?? {}) as Record<string, unknown>;
      if (type === 'text') return typeof text === 'string';
      const media =
        type === 'image_url' ? imageUrl : type === 'video_url' ? videoUrl : type === 'audio_url' ? audioUrl : undefined;
      return typeof (media as { readonly url?: unknown } | undefined)?.url === 'string';
    })
  );
}

/** Image URLs carried by a tool result's content parts. */
export function resultImageUrls(output: unknown): string[] {
  return isResultParts(output)
    ? output.flatMap((part) => (part.type === 'image_url' ? [part.imageUrl.url] : []))
    : [];
}

/**
 * Content parts → ACP tool content. The engine wraps inline media in
 * `<image>…</image>` text parts; those wrapper lines are not prose and are
 * dropped when they sit next to the media part they belong to.
 */
export function partsToAcpContent(
  parts: readonly ResultPart[],
  images?: ReadonlyMap<string, AcpImage>,
): ToolCallContent[] {
  return parts.flatMap((part, index): ToolCallContent[] => {
    if (part.type === 'text') {
      const wrapsMedia =
        (mediaUrl(parts[index + 1]) !== undefined && MEDIA_OPEN_TAG.test(part.text)) ||
        (mediaUrl(parts[index - 1]) !== undefined && MEDIA_CLOSE_TAG.test(part.text));
      return part.text.length === 0 || wrapsMedia
        ? []
        : [{ type: 'content', content: { type: 'text', text: part.text } }];
    }
    const url = mediaUrl(part) ?? '';
    const image = images?.get(url);
    if (image !== undefined) return [{ type: 'content', content: { type: 'image', ...image } }];
    if (/^https?:/i.test(url)) return [{ type: 'content', content: { type: 'resource_link', uri: url, name: url } }];
    return [{ type: 'content', content: { type: 'text', text: `[${part.type.replace(/_url$/, '')}]` } }];
  });
}
