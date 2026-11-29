import type { SearchResult } from './types';

export const MCP_SEARCH_PROJECTION = 'compact_v1' as const;
const MCP_SEARCH_EXCERPT_CHARS = 640;

function boundedLabel(value: unknown): { value: string; truncated: boolean } | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  return { value: value.slice(0, 256), truncated: value.length > 256 };
}

function compactMetadata(metadata: SearchResult['metadata']): SearchResult['metadata'] {
  const output: SearchResult['metadata'] = {};
  const fileId = metadata.file_id;
  if (typeof fileId === 'string' && fileId.trim() && fileId.length <= 256) output.file_id = fileId;

  const label = boundedLabel(metadata.filename ?? metadata.source);
  if (label) {
    output.filename = label.value;
    if (label.truncated) output.filename_truncated = true;
  }

  return output;
}

function matchedSourceTokens(metadata: SearchResult['metadata']): string[] {
  const values = metadata.lexical_matched_terms;
  if (!Array.isArray(values)) return [];
  return values.flatMap((value) => {
    if (typeof value !== 'string') return [];
    const token = value.split('~').at(-1)?.toLowerCase() ?? '';
    return /^[a-z0-9][a-z0-9-]{2,}$/.test(token) ? [token] : [];
  });
}

function scoredMatchOffset(text: string, metadata: SearchResult['metadata']): number {
  const matches = new Map(matchedSourceTokens(metadata).map((token) => [token, true]));
  if (matches.size === 0) return 0;
  for (const match of text.matchAll(/[a-z0-9][a-z0-9-]{2,}/gi)) {
    if (matches.has(match[0].toLowerCase())) return (match.index ?? 0) + Math.floor(match[0].length / 2);
  }
  return 0;
}

function boundedExcerpt(text: string, metadata: SearchResult['metadata']): { content: string; truncated: boolean } {
  if (text.length <= MCP_SEARCH_EXCERPT_CHARS) return { content: text, truncated: false };
  const windowLength = MCP_SEARCH_EXCERPT_CHARS - 2;
  const center = scoredMatchOffset(text, metadata);
  const start = Math.max(0, Math.min(text.length - windowLength, center - Math.floor(windowLength / 2)));
  const end = start + windowLength;
  return {
    content: `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`,
    truncated: true,
  };
}

function boundedSearchResult(result: SearchResult) {
  const fileId = result.metadata.file_id;
  if (
    typeof result.document_id !== 'string' ||
    !result.document_id.trim() ||
    result.document_id.length > 256 ||
    typeof result.chunk_id !== 'string' ||
    !result.chunk_id.trim() ||
    result.chunk_id.length > 256 ||
    typeof fileId !== 'string' ||
    !fileId.trim() ||
    fileId.length > 256
  )
    return null;
  const sourceContent = result.metadata.parser_source === 'pptx' ? result.chunk_content.replace(/^\[Slide\s+\d+\]\s*/i, '') : result.chunk_content;
  const content = sourceContent.replace(/\s+/g, ' ').trim();
  const excerpt = boundedExcerpt(content, result.metadata);
  return {
    document_id: result.document_id,
    chunk_id: result.chunk_id,
    chunk_content: excerpt.content,
    chunk_content_truncated: excerpt.truncated,
    score: result.score,
    metadata: compactMetadata(result.metadata),
  };
}

export function compactMcpSearchResults(results: SearchResult[]) {
  const data = results.flatMap((result) => {
    const bounded = boundedSearchResult(result);
    return bounded ? [bounded] : [];
  });
  return {
    mcp_projection: MCP_SEARCH_PROJECTION,
    data,
    omitted_invalid_id_count: results.length - data.length,
  };
}
