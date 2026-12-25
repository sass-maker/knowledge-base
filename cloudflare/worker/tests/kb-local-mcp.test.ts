import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createKnowledgeBaseMcp, KNOWLEDGEBASE_ORIGIN } from '../scripts/kb-mcp.mjs';

const now = () => new Date('2026-11-30T00:00:00.000Z');
const revision = 'c'.repeat(64);
const page = { page: 2, revision };
const result = (overrides: Record<string, unknown> = {}) => ({
  document_id: 'doc-1',
  chunk_id: 'chunk-1',
  chunk_content: 'Grounded source excerpt.',
  chunk_content_truncated: false,
  score: 0.91,
  metadata: { file_id: 'file-123', filename: 'source.pdf', ...page },
  ...overrides,
});

function firstText(response: unknown): string {
  if (!response || typeof response !== 'object') return '';
  const content = (response as { content?: unknown }).content;
  if (!Array.isArray(content)) return '';
  const first = (content as Array<{ type?: string; text?: string }>)[0];
  return first?.type === 'text' ? (first.text ?? '') : '';
}

async function clientFor(server: ReturnType<typeof createKnowledgeBaseMcp>) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'knowledge-base-test', version: '1.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

test('bounded lexical KB search uses the bearer boundary and returns fully bounded citations', async () => {
  let calls = 0;
  const fetchImpl: typeof fetch = async (input, init) => {
    calls += 1;
    expect(String(input)).toBe(`${KNOWLEDGEBASE_ORIGIN}/v1/kb/search`);
    expect(init?.method).toBe('POST');
    const headers = new Headers(init?.headers);
    expect(headers.get('authorization')).toBe('Bearer fixture-service-key');
    expect(headers.get('content-type')).toBe('application/json');
    expect(headers.get('x-rag-key')).toBeNull();
    expect(headers.get('x-kb-project')).toBeNull();
    expect(headers.get('cookie')).toBeNull();
    expect(init?.redirect).toBe('error');
    expect(JSON.parse(String(init?.body))).toEqual({
      domain: 'Legal Research',
      query: 'risk factor',
      top_k: 7,
      mode: 'lexical',
      mcp_projection: 'compact_v2',
    });
    return Response.json(
      {
        mcp_projection: 'compact_v2',
        omitted_invalid_id_count: 2,
        omitted_ambiguous_pptx_count: 1,
        omitted_ambiguous_parser_count: 1,
        omitted_unmatched_evidence_count: 0,
        omitted_unverified_page_count: 0,
        omitted_result_limit_count: 0,
        candidate_limit_reached: false,
        data: [
          result({ document_id: '', chunk_id: 'chunk-empty-document' }),
          result({ document_id: 'doc-whitespace-id', chunk_id: '  ' }),
          result({ metadata: { file_id: 'file-123', filename: 'f'.repeat(256), filename_truncated: true, ...page } }),
          result({ document_id: 'doc-long', chunk_id: 'chunk-long', chunk_content: 'x'.repeat(640), chunk_content_truncated: true }),
          result({
            document_id: 'doc-page-fallback',
            chunk_id: 'chunk-page-fallback',
            metadata: { file_id: 'file-page-fallback', filename: 'fallback.pdf', ...page },
          }),
          result({ document_id: 'doc-no-file', chunk_id: 'chunk-no-file', metadata: { filename: 'no-file.pdf', ...page } }),
        ],
      },
      { headers: { 'X-KB-Search-Projection': 'compact_v2' } },
    );
  };
  const server = createKnowledgeBaseMcp({ serviceKey: 'fixture-service-key', fetchImpl, now });
  const { client, close } = await clientFor(server);
  try {
    const listing = await client.listTools();
    expect(listing.tools.map(({ name }) => name)).toEqual(['search_knowledge_base', 'get_knowledge_base_page']);
    const response = await client.callTool({
      name: 'search_knowledge_base',
      arguments: { domain: ' Legal Research ', query: 'risk factor', top_k: 7 },
    });
    expect(response.isError).toBeUndefined();
    const output = response.structuredContent as {
      source: { service: string; url: string; retrievedAt: string };
      citations: Array<{
        file_id: string;
        page_start: number | null;
        page_end: number | null;
        slide_number: number | null;
        location_label: string;
        excerpt: string;
        excerpt_truncated: boolean;
      }>;
      retrievedCount: number;
      omittedUncitedCount: number;
      omittedInvalidIdCount: number;
      omittedAmbiguousPptxCount: number;
      omittedAmbiguousParserCount: number;
      omittedUnmatchedEvidenceCount: number;
      omittedResultLimitCount: number;
      candidateLimitReached: boolean;
      truncated: boolean;
    };
    expect(output.source).toEqual({
      service: 'Knowledge Base',
      url: `${KNOWLEDGEBASE_ORIGIN}/v1/kb/search`,
      retrievedAt: now().toISOString(),
    });
    expect(output.citations).toHaveLength(3);
    expect(output.citations[0]).toMatchObject({
      file_id: 'file-123',
      filename: 'f'.repeat(256),
      filename_truncated: true,
      location_label: 'Page 2',
      page_start: 2,
      page_end: 2,
      revision,
      page_url: `${KNOWLEDGEBASE_ORIGIN}/v1/kb/files/file-123/pages/2?revision=${revision}`,
      excerpt: 'Grounded source excerpt.',
      excerpt_truncated: false,
    });
    expect(output.citations[1]?.excerpt).toHaveLength(640);
    expect(output.citations[1]?.excerpt_truncated).toBe(true);
    expect(output.citations[2]).toMatchObject({
      filename: 'fallback.pdf',
      page_start: 2,
      page_end: 2,
      location_label: 'Page 2',
    });
    expect(output.retrievedCount).toBe(3);
    expect(output.omittedUncitedCount).toBe(0);
    expect(output.omittedInvalidIdCount).toBe(5);
    expect(output.omittedAmbiguousPptxCount).toBe(1);
    expect(output.omittedAmbiguousParserCount).toBe(1);
    expect(output.omittedUnmatchedEvidenceCount).toBe(0);
    expect(output.omittedResultLimitCount).toBe(0);
    expect(output.candidateLimitReached).toBe(false);
    expect(output.truncated).toBe(true);

    expect(JSON.parse(firstText(response))).toEqual(output);

    const invalid = await client.callTool({ name: 'search_knowledge_base', arguments: { domain: ' ', query: 'secret', top_k: 11 } });
    expect(invalid.isError).toBe(true);
    expect(calls).toBe(1);
  } finally {
    await close();
  }
});

const script = fileURLToPath(new URL('../scripts/kb-mcp.mjs', import.meta.url).href);

test.each(['', 'fixture-only-key'])('offline probe validates a local citation and blocks both retrieval tools with or without a key', async (key) => {
  const denyFetch = 'globalThis.fetch = () => process.exit(79);';
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', `data:text/javascript,${encodeURIComponent(denyFetch)}`, script, '--probe'],
    env: key ? { RAG_SERVICE_KEY: key } : {},
  });
  const client = new Client({ name: 'offline-probe-test', version: '1.0.0' });
  try {
    await client.connect(transport);
    expect((await client.listTools()).tools.map(({ name }) => name)).toEqual(['search_knowledge_base', 'get_knowledge_base_page', 'knowledge_base_probe']);
    for (const call of [
      { name: 'search_knowledge_base', arguments: { domain: 'legal', query: 'example' } },
      { name: 'get_knowledge_base_page', arguments: { file_id: 'doc', page: 1, revision } },
    ]) {
      const response = await client.callTool(call);
      expect(response.isError).toBe(true);
      expect(firstText(response)).toContain('Private retrieval is disabled');
    }
    const result = await client.callTool({ name: 'knowledge_base_probe', arguments: {} });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toEqual({ ok: true, mode: 'offline', projection: 'compact_v2' });
    expect(JSON.parse(firstText(result))).toEqual(result.structuredContent);
    expect((await client.callTool({ name: 'knowledge_base_probe', arguments: { query: 'unexpected' } })).isError).toBe(true);
  } finally {
    await client.close();
  }
});

test('normal launch still rejects a missing key and probe mode rejects additional flags', () => {
  for (const args of [[], ['--probe', '--unknown'], ['--probes']]) {
    const result = spawnSync('/usr/bin/env', ['-i', process.execPath, script, ...args], { encoding: 'utf8', timeout: 5000 });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('failed to start');
    expect(result.stdout).toBe('');
  }
});

test('direct Node launch exposes only the fixed origin and uses lexical compact retrieval', async () => {
  const fixture = fileURLToPath(new URL('./kb-mcp-fetch-fixture.mjs', import.meta.url).href);
  const workerDirectory = fileURLToPath(new URL('..', import.meta.url).href);
  const env = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    LANG: process.env.LANG ?? 'C',
    NODE_OPTIONS: `--import=${pathToFileURL(fixture).href}`,
    RAG_SERVICE_KEY: 'fixture-only-key',
  };
  const transport = new StdioClientTransport({
    command: '/usr/bin/env',
    args: ['node', 'scripts/kb-mcp.mjs'],
    cwd: workerDirectory,
    env,
    stderr: 'pipe',
  });
  const client = new Client({ name: 'knowledge-base-stdio-smoke', version: '1.0.0' });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    expect(tools.map(({ name }) => name)).toEqual(['search_knowledge_base', 'get_knowledge_base_page']);
    const resultCall = await client.callTool({ name: 'search_knowledge_base', arguments: { domain: 'legal', query: 'contract terms' } });
    expect(resultCall.isError).toBeUndefined();
    const citation = (resultCall.structuredContent as { citations: Array<{ file_id: string; page_start: number; revision: string }> }).citations[0]!;
    expect(citation).toMatchObject({ file_id: 'file-123', page_start: 2, revision });
    expect(JSON.parse(firstText(resultCall))).toMatchObject({
      source: { url: `${KNOWLEDGEBASE_ORIGIN}/v1/kb/search` },
      domain: 'legal',
      citations: [{ file_id: 'file-123' }],
    });
    const retrieved = await client.callTool({
      name: 'get_knowledge_base_page',
      arguments: { file_id: citation.file_id, page: citation.page_start, revision: citation.revision },
    });
    expect(retrieved.isError).toBeUndefined();
    expect(retrieved.structuredContent).toMatchObject({ file_id: 'file-123', page: 2, revision, text: 'Fixture source excerpt.', next_offset: null });
  } finally {
    await client.close();
  }
});

test('older Worker without compact projection is rejected with a fixed compatibility message', async () => {
  const server = createKnowledgeBaseMcp({
    serviceKey: 'fixture-service-key',
    fetchImpl: async () => Response.json({ project: 'tenant', data: [result()] }),
  });
  const { client, close } = await clientFor(server);
  try {
    const response = await client.callTool({ name: 'search_knowledge_base', arguments: { domain: 'legal', query: 'contract terms' } });
    expect(response.isError).toBe(true);
    expect(firstText(response)).toBe('Knowledge Base Worker lacks verified page search support; update the Worker before connecting.');
  } finally {
    await close();
  }
});

test('oversized compact response reports the response bound without misclassifying Worker capability', async () => {
  const server = createKnowledgeBaseMcp({
    serviceKey: 'fixture-service-key',
    fetchImpl: async () =>
      Response.json(
        {
          mcp_projection: 'compact_v2',
          omitted_invalid_id_count: 0,
          omitted_ambiguous_pptx_count: 0,
          omitted_ambiguous_parser_count: 0,
          omitted_unmatched_evidence_count: 0,
          omitted_unverified_page_count: 0,
          omitted_result_limit_count: 0,
          candidate_limit_reached: false,
          data: [],
          oversized_test_payload: 'x'.repeat(1_000_000),
        },
        { headers: { 'X-KB-Search-Projection': 'compact_v2' } },
      ),
  });
  const { client, close } = await clientFor(server);
  try {
    const response = await client.callTool({ name: 'search_knowledge_base', arguments: { domain: 'legal', query: 'contract terms' } });
    expect(response.isError).toBe(true);
    expect(firstText(response)).toBe('Knowledge Base compact search response exceeded the 1 MB safety limit.');
  } finally {
    await close();
  }
});

test('missing projection header is rejected before an oversized body is read', async () => {
  let bodyReads = 0;
  const server = createKnowledgeBaseMcp({
    serviceKey: 'fixture-service-key',
    fetchImpl: async () =>
      new Response(
        new ReadableStream(
          {
            pull(controller) {
              bodyReads += 1;
              controller.enqueue(new TextEncoder().encode('x'.repeat(1_000_001)));
              controller.close();
            },
          },
          { highWaterMark: 0 },
        ),
      ),
  });
  const { client, close } = await clientFor(server);
  try {
    const response = await client.callTool({ name: 'search_knowledge_base', arguments: { domain: 'legal', query: 'contract' } });
    expect(response.isError).toBe(true);
    expect(firstText(response)).toBe('Knowledge Base Worker lacks verified page search support; update the Worker before connecting.');
    expect(bodyReads).toBe(0);
  } finally {
    await close();
  }
});

test('invalid compact envelopes return a specific safe diagnostic', async () => {
  const server = createKnowledgeBaseMcp({
    serviceKey: 'fixture-service-key',
    fetchImpl: async () =>
      Response.json(
        {
          mcp_projection: 'compact_v2',
          omitted_invalid_id_count: 'not-a-number',
          omitted_ambiguous_pptx_count: 0,
          omitted_ambiguous_parser_count: 0,
          omitted_unmatched_evidence_count: 0,
          omitted_unverified_page_count: 0,
          omitted_result_limit_count: 0,
          candidate_limit_reached: false,
          data: [],
        },
        { headers: { 'X-KB-Search-Projection': 'compact_v2' } },
      ),
  });
  const { client, close } = await clientFor(server);
  try {
    const response = await client.callTool({ name: 'search_knowledge_base', arguments: { domain: 'legal', query: 'contract' } });
    expect(response.isError).toBe(true);
    expect(firstText(response)).toBe('Knowledge Base Worker returned an invalid compact search response.');
  } finally {
    await close();
  }
});

test('malformed compact rows are rejected instead of being counted as invalid-ID omissions', async () => {
  const server = createKnowledgeBaseMcp({
    serviceKey: 'fixture-service-key',
    fetchImpl: async () =>
      Response.json(
        {
          mcp_projection: 'compact_v2',
          omitted_invalid_id_count: 0,
          omitted_ambiguous_pptx_count: 0,
          omitted_ambiguous_parser_count: 0,
          omitted_unmatched_evidence_count: 0,
          omitted_unverified_page_count: 0,
          omitted_result_limit_count: 0,
          candidate_limit_reached: false,
          data: [result({ document_id: '', metadata: [] })],
        },
        { headers: { 'X-KB-Search-Projection': 'compact_v2' } },
      ),
  });
  const { client, close } = await clientFor(server);
  try {
    const response = await client.callTool({ name: 'search_knowledge_base', arguments: { domain: 'legal', query: 'contract' } });
    expect(response.isError).toBe(true);
    expect(firstText(response)).toBe('Knowledge Base Worker returned an invalid compact search response.');
  } finally {
    await close();
  }
});

test('compact omission totals cannot exceed the Worker candidate boundary', async () => {
  const server = createKnowledgeBaseMcp({
    serviceKey: 'fixture-service-key',
    fetchImpl: async () =>
      Response.json(
        {
          mcp_projection: 'compact_v2',
          omitted_invalid_id_count: 200,
          omitted_ambiguous_pptx_count: 0,
          omitted_ambiguous_parser_count: 0,
          omitted_unmatched_evidence_count: 0,
          omitted_unverified_page_count: 0,
          omitted_result_limit_count: 0,
          candidate_limit_reached: false,
          data: [result()],
        },
        { headers: { 'X-KB-Search-Projection': 'compact_v2' } },
      ),
  });
  const { client, close } = await clientFor(server);
  try {
    const response = await client.callTool({ name: 'search_knowledge_base', arguments: { domain: 'legal', query: 'contract' } });
    expect(response.isError).toBe(true);
    expect(firstText(response)).toBe('Knowledge Base Worker returned an invalid compact search response.');
  } finally {
    await close();
  }
});

test('invalid UTF-8 and rejected HTTP bodies fail safely and release the response stream', async () => {
  const envelope = {
    mcp_projection: 'compact_v2',
    omitted_invalid_id_count: 0,
    omitted_ambiguous_pptx_count: 0,
    omitted_ambiguous_parser_count: 0,
    omitted_unmatched_evidence_count: 0,
    omitted_unverified_page_count: 0,
    omitted_result_limit_count: 0,
    candidate_limit_reached: false,
    data: [result()],
  };
  const bytes = new TextEncoder().encode(JSON.stringify(envelope));
  const excerptOffset = new TextDecoder().decode(bytes).indexOf('Grounded');
  bytes[excerptOffset] = 0xff;
  const invalidUtfServer = createKnowledgeBaseMcp({
    serviceKey: 'fixture-service-key',
    fetchImpl: async () => new Response(bytes, { headers: { 'X-KB-Search-Projection': 'compact_v2' } }),
  });
  const invalidClient = await clientFor(invalidUtfServer);
  try {
    const response = await invalidClient.client.callTool({ name: 'search_knowledge_base', arguments: { domain: 'legal', query: 'contract' } });
    expect(response.isError).toBe(true);
    expect(firstText(response)).toBe('Knowledge Base Worker returned an invalid compact search response.');
  } finally {
    await invalidClient.close();
  }

  let canceled = false;
  const rejectedServer = createKnowledgeBaseMcp({
    serviceKey: 'fixture-service-key',
    fetchImpl: async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('rejected'));
          },
          cancel() {
            canceled = true;
          },
        }),
        { status: 503 },
      ),
  });
  const rejectedClient = await clientFor(rejectedServer);
  try {
    const response = await rejectedClient.client.callTool({ name: 'search_knowledge_base', arguments: { domain: 'legal', query: 'contract' } });
    expect(response.isError).toBe(true);
    expect(canceled).toBe(true);
  } finally {
    await rejectedClient.close();
  }
});

test('malformed credentials and upstream failures never disclose secret or response text', async () => {
  let invalidKeyError = '';
  try {
    createKnowledgeBaseMcp({ serviceKey: 'bad\r\nBearer leaked-synthetic-key' });
  } catch (error) {
    invalidKeyError = error instanceof Error ? error.message : String(error);
  }
  expect(invalidKeyError).toContain('valid Knowledge Base service key');
  expect(invalidKeyError).not.toContain('leaked-synthetic-key');

  const server = createKnowledgeBaseMcp({
    serviceKey: 'fixture-service-key',
    fetchImpl: async () => new Response('private upstream payload: synthetic-secret', { status: 200, headers: { 'X-KB-Search-Projection': 'compact_v2' } }),
  });
  const { client, close } = await clientFor(server);
  try {
    const response = await client.callTool({ name: 'search_knowledge_base', arguments: { domain: 'legal', query: 'secret' } });
    expect(response.isError).toBe(true);
    expect(response.content).toEqual([{ type: 'text', text: 'Knowledge Base Worker returned an invalid compact search response.' }]);
    expect(JSON.stringify(response)).not.toContain('synthetic-secret');
  } finally {
    await close();
  }
});
