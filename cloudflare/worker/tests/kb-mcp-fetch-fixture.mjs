const expectedUrl = 'https://knowledgebase.sarthakagrawal927.workers.dev/v1/kb/search';

globalThis.fetch = async (input, init) => {
  const headers = new Headers(init?.headers);
  const body = JSON.parse(String(init?.body));
  const authorized = headers.get('authorization') === 'Bearer fixture-only-key';
  const fixedLexicalSearch =
    String(input) === expectedUrl &&
    init?.method === 'POST' &&
    init?.redirect === 'error' &&
    body.mode === 'lexical' &&
    body.mcp_projection === 'compact_v1' &&
    !headers.has('x-kb-project');
  if (!authorized || !fixedLexicalSearch) return Response.json({ error: 'Fixture contract mismatch' }, { status: 500 });

  return Response.json(
    {
      mcp_projection: 'compact_v1',
      omitted_invalid_id_count: 0,
      omitted_ambiguous_pptx_count: 0,
      omitted_ambiguous_parser_count: 0,
      omitted_unmatched_evidence_count: 0,
      omitted_result_limit_count: 0,
      candidate_limit_reached: false,
      data: [
        {
          document_id: 'doc-fixture',
          chunk_id: 'chunk-fixture',
          chunk_content: 'Fixture source excerpt.',
          chunk_content_truncated: false,
          score: 0.91,
          metadata: { file_id: 'file-123', filename: 'fixture.pdf' },
        },
      ],
    },
    { headers: { 'X-KB-Search-Projection': 'compact_v1' } },
  );
};
