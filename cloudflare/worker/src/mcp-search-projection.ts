import type { SearchResult } from './types';

export const MCP_SEARCH_PROJECTION = 'compact_v1' as const;
export const MCP_SEARCH_EXCERPT_CHARS = 640;

function boundedLabel(value: unknown): { value: string; truncated: boolean } | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  return { value: value.slice(0, 256), truncated: value.length > 256 };
}

function positivePage(value: unknown): number | null {
  const parsed = typeof value === 'number' || typeof value === 'string' ? Number(value) : NaN;
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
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

  for (const key of ['page_start', 'page_end', 'page', 'slide'] as const) {
    const value = positivePage(metadata[key]);
    if (value !== null) output[key] = value;
  }
  return output;
}

function matchOffset(text: string, query: string): number {
  const lowered = text.toLowerCase();
  const normalizedQuery = query.toLowerCase().trim().replace(/\s+/g, ' ');
  if (normalizedQuery) {
    const exact = lowered.indexOf(normalizedQuery);
    if (exact >= 0) return exact + Math.floor(normalizedQuery.length / 2);
  }

  const terms = query.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? [];
  const matches = terms
    .map((term) => ({ term, offset: lowered.indexOf(term) }))
    .filter(({ offset }) => offset >= 0)
    .sort((a, b) => b.term.length - a.term.length || a.offset - b.offset);
  const match = matches[0];
  return match ? match.offset + Math.floor(match.term.length / 2) : 0;
}

export function compactMcpSearchResults(results: SearchResult[], query: string) {
  return {
    mcp_projection: MCP_SEARCH_PROJECTION,
    data: results.map((result) => {
      const normalized = result.chunk_content.replace(/\s+/g, ' ').trim();
      if (normalized.length <= MCP_SEARCH_EXCERPT_CHARS) {
        return {
          document_id: result.document_id,
          chunk_id: result.chunk_id,
          chunk_content: normalized,
          chunk_content_truncated: false,
          score: result.score,
          metadata: compactMetadata(result.metadata),
        };
      }

      const windowLength = MCP_SEARCH_EXCERPT_CHARS - 2;
      const center = matchOffset(normalized, query);
      const start = Math.max(0, Math.min(normalized.length - windowLength, center - Math.floor(windowLength / 2)));
      const end = start + windowLength;
      const excerpt = `${start > 0 ? '…' : ''}${normalized.slice(start, end)}${end < normalized.length ? '…' : ''}`;
      return {
        document_id: result.document_id,
        chunk_id: result.chunk_id,
        chunk_content: excerpt,
        chunk_content_truncated: true,
        score: result.score,
        metadata: compactMetadata(result.metadata),
      };
    }),
  };
}
