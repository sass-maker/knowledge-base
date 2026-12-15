import { describe, expect, it } from 'vitest';
import { compactMcpSearchResults } from '../src/mcp-search-projection';
import { verifiedMcpSearchResults } from '../src/verified-mcp-search';
import type { SearchResult } from '../src/types';

function result(index: number, content: string, matchedTerms: string[] = ['needle']): SearchResult {
  return {
    document_id: `document-${index}`,
    chunk_id: `chunk-${index}`,
    chunk_content: content,
    score: 1,
    metadata: { file_id: `file-${index}`, lexical_matched_terms: matchedTerms },
  };
}

describe('compact MCP lexical projection', () => {
  it('chooses a shorter scored span when the first scored token cannot fit', () => {
    const longToken = 'a'.repeat(700);
    const row = result(1, `${longToken} authored risk detail`, [longToken, 'risk']);
    const projection = compactMcpSearchResults([row], 1);

    expect(projection.data).toHaveLength(1);
    expect(projection.data[0]?.chunk_content).toContain('risk');
    expect(projection.data[0]?.chunk_content).not.toContain(longToken);
    expect(projection.omitted_unmatched_evidence_count).toBe(0);
  });

  it('counts only eligible ranked results after the requested result limit', () => {
    const rows = Array.from({ length: 51 }, (_, index) => result(index, `needle evidence row ${index}`));
    const projection = compactMcpSearchResults(rows, 10, 0, false);

    expect(projection.data).toHaveLength(10);
    expect(projection.omitted_result_limit_count).toBe(41);
    expect(projection.candidate_limit_reached).toBe(false);
  });

  it('counts rows with no scorer-matched source span as omitted evidence', () => {
    const projection = compactMcpSearchResults([result(1, 'authored source without the score token', ['missing'])], 5);

    expect(projection.data).toHaveLength(0);
    expect(projection.omitted_unmatched_evidence_count).toBe(1);
  });

  it('reports ambiguous page locations, absent files, and unmatched source text separately', async () => {
    const documents = new Map([
      ['file-1', { fileId: 'file-1', filename: 'two-pages.pdf', revision: 'c'.repeat(64), pages: ['needle one', 'needle two'] }],
      ['file-3', { fileId: 'file-3', filename: 'unmatched.pdf', revision: 'd'.repeat(64), pages: ['original file'] }],
    ]);
    const hits = [result(1, 'aggregate needle evidence'), result(2, 'needle missing'), result(3, 'needle synthetic')];
    const projection = await verifiedMcpSearchResults(hits, 10, async (id) => documents.get(id) ?? null, 0, 0, false);
    expect(projection.data).toEqual([]);
    expect(projection.omitted_unverified_page_count).toBe(2);
    expect(projection.omitted_unmatched_evidence_count).toBe(1);

    const located = await verifiedMcpSearchResults([result(1, 'needle two')], 1, async (id) => documents.get(id) ?? null, 0, 0, false);
    expect(located.data).toMatchObject([{ chunk_content: 'needle two', metadata: { file_id: 'file-1', page: 2 } }]);
  });

  it('withholds unrelated token matches and leaves absent labels out of the response', async () => {
    const pdf = { fileId: 'file-1', filename: '', revision: 'c'.repeat(64), pages: ['needle in a different document'] };
    const project = (text: string) => verifiedMcpSearchResults([result(1, text)], 1, async () => pdf, 0, 0, false);
    expect(await project('needle with other context')).toMatchObject({ data: [], omitted_unverified_page_count: 1 });
    const verified = await project('start of document needle in a different document');
    expect(verified.data[0]?.metadata).toMatchObject({ page: 1 });
    expect(verified.data[0]?.metadata).not.toHaveProperty('filename');
  });
});
