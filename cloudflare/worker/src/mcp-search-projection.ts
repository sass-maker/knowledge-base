import type { SearchResult } from './types';

export const MCP_SEARCH_PROJECTION = 'compact_v1' as const;
export const MCP_SEARCH_CANDIDATE_LIMIT = 50;
export const MCP_SEARCH_SCAN_LIMIT = 200;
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

export function matchedSourceTokens(metadata: SearchResult['metadata']): string[] {
  const values = metadata.lexical_matched_terms;
  if (!Array.isArray(values)) return [];
  return values.flatMap((value) => {
    if (typeof value !== 'string') return [];
    const token = value.split('~').at(-1)?.toLowerCase() ?? '';
    return /^[a-z0-9][a-z0-9-]{2,}$/.test(token) ? [token] : [];
  });
}

function lowercaseWithSourceOffsets(text: string): { normalized: string; sourceOffsets: number[] } {
  let normalized = '';
  const sourceOffsets: number[] = [];
  for (let sourceOffset = 0; sourceOffset < text.length; ) {
    const character = String.fromCodePoint(text.codePointAt(sourceOffset) ?? 0);
    const lowered = character.toLowerCase();
    normalized += lowered;
    for (let index = 0; index < lowered.length; index += 1) sourceOffsets.push(sourceOffset);
    sourceOffset += character.length;
  }
  return { normalized, sourceOffsets };
}

function scoredMatchSpans(text: string, metadata: SearchResult['metadata']): Array<{ start: number; end: number }> {
  const matches = new Map(matchedSourceTokens(metadata).map((token) => [token, true]));
  if (matches.size === 0) return [];
  const { normalized, sourceOffsets } = lowercaseWithSourceOffsets(text);
  const spans: Array<{ start: number; end: number }> = [];
  for (const match of normalized.matchAll(/[a-z0-9][a-z0-9-]{2,}/g)) {
    if (matches.has(match[0])) {
      const start = sourceOffsets[match.index ?? 0] ?? 0;
      const end = (sourceOffsets[(match.index ?? 0) + match[0].length - 1] ?? start) + 1;
      spans.push({ start, end });
    }
  }
  return spans;
}

export function boundedExcerpt(text: string, metadata: SearchResult['metadata']): { content: string; truncated: boolean } {
  const spans = scoredMatchSpans(text, metadata);
  if (text.length <= MCP_SEARCH_EXCERPT_CHARS) return spans.length ? { content: text, truncated: false } : { content: '', truncated: true };
  const windowLength = MCP_SEARCH_EXCERPT_CHARS - 2;
  const span = spans.find((match) => match.end - match.start <= windowLength);
  if (!span || span.end - span.start > windowLength) return { content: '', truncated: true };
  const center = span.start + Math.floor((span.end - span.start) / 2);
  const start = Math.max(0, Math.min(text.length - windowLength, center - Math.floor(windowLength / 2)));
  const end = start + windowLength;
  return {
    content: `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`,
    truncated: true,
  };
}

export function hasValidMcpIdentifiers(result: { document_id: unknown; chunk_id: unknown; metadata: SearchResult['metadata'] }): boolean {
  const fileId = result.metadata.file_id;
  return (
    typeof result.document_id === 'string' &&
    result.document_id.trim().length > 0 &&
    result.document_id.length <= 256 &&
    typeof result.chunk_id === 'string' &&
    result.chunk_id.trim().length > 0 &&
    result.chunk_id.length <= 256 &&
    typeof fileId === 'string' &&
    fileId.trim().length > 0 &&
    fileId.length <= 256
  );
}

function boundedSearchResult(result: SearchResult) {
  if (!hasValidMcpIdentifiers(result)) return null;
  const content = result.chunk_content.replace(/\s+/g, ' ').trim();
  const excerpt = boundedExcerpt(content, result.metadata);
  if (!excerpt.content) return null;
  return {
    document_id: result.document_id,
    chunk_id: result.chunk_id,
    chunk_content: excerpt.content,
    chunk_content_truncated: excerpt.truncated,
    score: result.score,
    metadata: compactMetadata(result.metadata),
  };
}

export function hasAmbiguousPptxMetadata(metadata: SearchResult['metadata']): boolean {
  const labels = [metadata.filename, metadata.source];
  return (
    metadata.parser_source === 'pptx' ||
    metadata.parser_source === 'worker-pptx-xml-v1' ||
    metadata.slide !== undefined ||
    labels.some((label) => typeof label === 'string' && /\.pptx(?:$|[?#])/i.test(label))
  );
}

export function hasAmbiguousGeneratedParserMetadata(metadata: SearchResult['metadata']): boolean {
  return metadata.parser_source === 'pdf' || metadata.parser_source === 'xlsx' || metadata.parser_table === true;
}

export function compactMcpSearchResults(
  results: SearchResult[],
  limit: number,
  ambiguousPptxCandidates = 0,
  candidateLimitReached = false,
  invalidIdCandidates = 0,
  ambiguousParserCandidates = 0,
) {
  const data: NonNullable<ReturnType<typeof boundedSearchResult>>[] = [];
  let omittedInvalidIdCount = 0;
  let omittedAmbiguousPptxCount = 0;
  let omittedAmbiguousParserCount = 0;
  let omittedUnmatchedEvidenceCount = 0;
  let omittedResultLimitCount = 0;
  for (const result of results) {
    if (data.length >= limit) {
      if (hasValidMcpIdentifiers(result)) omittedResultLimitCount += 1;
      continue;
    }
    if (hasAmbiguousPptxMetadata(result.metadata)) {
      omittedAmbiguousPptxCount += 1;
      continue;
    }
    if (hasAmbiguousGeneratedParserMetadata(result.metadata)) {
      omittedAmbiguousParserCount += 1;
      continue;
    }
    const bounded = boundedSearchResult(result);
    if (bounded) data.push(bounded);
    else if (hasValidMcpIdentifiers(result)) omittedUnmatchedEvidenceCount += 1;
    else omittedInvalidIdCount += 1;
  }
  return {
    mcp_projection: MCP_SEARCH_PROJECTION,
    data,
    omitted_invalid_id_count: omittedInvalidIdCount + invalidIdCandidates,
    omitted_ambiguous_pptx_count: omittedAmbiguousPptxCount + ambiguousPptxCandidates,
    omitted_ambiguous_parser_count: omittedAmbiguousParserCount + ambiguousParserCandidates,
    omitted_unmatched_evidence_count: omittedUnmatchedEvidenceCount,
    omitted_result_limit_count: omittedResultLimitCount,
    candidate_limit_reached: candidateLimitReached,
  };
}
