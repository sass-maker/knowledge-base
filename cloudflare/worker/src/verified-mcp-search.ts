import type { VerifiedPdf } from './mcp-page-evidence';
import { boundedExcerpt, matchedSourceTokens } from './mcp-search-projection';
import type { SearchResult } from './types';

export const MCP_VERIFIED_SEARCH_PROJECTION = 'compact_v2' as const;

function chooseVerifiedExcerpt(result: SearchResult, pdf: VerifiedPdf) {
  const sourceChunk = result.chunk_content.replace(/\s+/g, ' ').trim();
  const tokens = matchedSourceTokens(result.metadata);
  const matchedPages = pdf.pages.flatMap((text, index) => {
    const normalized = text.toLowerCase();
    if (!tokens.some((token) => normalized.includes(token))) return [];
    const excerpt = boundedExcerpt(text, result.metadata);
    return excerpt.content ? [{ page: index + 1, excerpt, exactChunk: !!sourceChunk && text.includes(sourceChunk) }] : [];
  });
  const exact = matchedPages.filter((match) => match.exactChunk);
  if (exact.length === 1) return exact[0];
  // A chunk may span several pages. A token alone does not tie the ranked chunk to this PDF.
  if (matchedPages.length === 1) {
    const only = matchedPages[0]!;
    return sourceChunk.includes(pdf.pages[only.page - 1]!) ? only : 'ambiguous';
  }
  return matchedPages.length > 1 ? 'ambiguous' : null;
}

export async function verifiedMcpSearchResults(
  results: SearchResult[],
  limit: number,
  lookup: (fileId: string) => Promise<VerifiedPdf | null>,
  invalidIds: number,
  ambiguousPptx: number,
  candidateLimitReached: boolean,
) {
  const data = [];
  let unverifiedPages = 0;
  let unmatched = 0;
  let resultLimit = 0;
  const citedPages = new Set<string>();
  for (const result of results) {
    if (data.length >= limit) {
      resultLimit += 1;
      continue;
    }
    const pdf = await lookup(String(result.metadata.file_id));
    if (!pdf) {
      unverifiedPages += 1;
      continue;
    }
    const match = chooseVerifiedExcerpt(result, pdf);
    if (match === 'ambiguous') {
      unverifiedPages += 1;
      continue;
    }
    if (!match) {
      unmatched += 1;
      continue;
    }
    const key = JSON.stringify([pdf.fileId, match.page]);
    if (citedPages.has(key)) {
      resultLimit += 1;
      continue;
    }
    citedPages.add(key);
    data.push({
      document_id: result.document_id,
      chunk_id: result.chunk_id,
      chunk_content: match.excerpt.content,
      chunk_content_truncated: match.excerpt.truncated,
      score: result.score,
      metadata: {
        file_id: pdf.fileId,
        ...(pdf.filename.trim() ? { filename: pdf.filename.slice(0, 256) } : {}),
        filename_truncated: pdf.filename.length > 256,
        page: match.page,
        revision: pdf.revision,
      },
    });
  }
  return {
    mcp_projection: MCP_VERIFIED_SEARCH_PROJECTION,
    data,
    omitted_invalid_id_count: invalidIds,
    omitted_ambiguous_pptx_count: ambiguousPptx,
    omitted_ambiguous_parser_count: 0,
    omitted_unmatched_evidence_count: unmatched,
    omitted_unverified_page_count: unverifiedPages,
    omitted_result_limit_count: resultLimit,
    candidate_limit_reached: candidateLimitReached,
  };
}
