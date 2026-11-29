import { createServer as createHttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createKnowledgeBaseMcp, KNOWLEDGEBASE_ORIGIN } from '../scripts/kb-mcp.mjs';

const now = () => new Date('2026-11-30T00:00:00.000Z');
const result = (overrides: Record<string, unknown> = {}) => ({
  document_id: 'doc-1',
  chunk_id: 'chunk-1',
  chunk_content: 'Grounded source excerpt.',
  score: 0.91,
  metadata: { file_id: 'file-123', filename: 'source.pdf', page_start: 4, page_end: 5 },
  ...overrides,
});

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

test('bounded KB search uses the existing bearer boundary and withholds uncited rows', async () => {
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
    expect(JSON.parse(String(init?.body))).toEqual({ domain: 'sec', query: 'risk factor', top_k: 3, mode: 'hybrid' });
    return Response.json({
      data: [
        result(),
        result({ document_id: 'doc-uncited', chunk_id: 'chunk-uncited', metadata: { filename: 'no-file-id.pdf' } }),
        result({ document_id: 'doc-long', chunk_id: 'chunk-long', chunk_content: 'x'.repeat(1_700) }),
      ],
    });
  };
  const server = createKnowledgeBaseMcp({ serviceKey: 'fixture-service-key', fetchImpl, now });
  const { client, close } = await clientFor(server);
  try {
    const listing = await client.listTools();
    expect(listing.tools.map(({ name }) => name)).toEqual(['search_knowledge_base']);
    const response = await client.callTool({
      name: 'search_knowledge_base',
      arguments: { domain: 'sec', query: 'risk factor', top_k: 3, mode: 'hybrid' },
    });
    expect(response.isError).toBeUndefined();
    const output = response.structuredContent as {
      source: { service: string; url: string; retrievedAt: string };
      citations: Array<{ file_id: string; page_start: number; page_end: number; excerpt: string; excerpt_truncated: boolean }>;
      retrievedCount: number;
      omittedUncitedCount: number;
      truncated: boolean;
    };
    expect(output.source).toEqual({
      service: 'Knowledge Base',
      url: `${KNOWLEDGEBASE_ORIGIN}/v1/kb/search`,
      retrievedAt: now().toISOString(),
    });
    expect(output.citations).toHaveLength(2);
    expect(output.citations[0]).toMatchObject({
      file_id: 'file-123',
      page_start: 4,
      page_end: 5,
      excerpt: 'Grounded source excerpt.',
      excerpt_truncated: false,
    });
    expect(output.citations[1]?.excerpt).toHaveLength(1_600);
    expect(output.citations[1]?.excerpt_truncated).toBe(true);
    expect(output.retrievedCount).toBe(3);
    expect(output.omittedUncitedCount).toBe(1);
    expect(output.truncated).toBe(true);

    const invalid = await client.callTool({ name: 'search_knowledge_base', arguments: { domain: '../other-tenant', query: 'secret', top_k: 11 } });
    expect(invalid.isError).toBe(true);
    expect(calls).toBe(1);
  } finally {
    await close();
  }
});

test('real stdio process talks only to an explicit loopback auth fixture', async () => {
  const requests: Array<{ authorization: string | undefined; body: Record<string, unknown>; project: string | undefined }> = [];
  const fixture = createHttpServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    requests.push({
      authorization: request.headers.authorization,
      body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>,
      project: typeof request.headers['x-kb-project'] === 'string' ? request.headers['x-kb-project'] : undefined,
    });
    if (request.url !== '/v1/kb/search' || request.method !== 'POST' || request.headers.authorization !== 'Bearer fixture-only-key') {
      response.writeHead(401).end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ data: [result()] }));
  });
  await new Promise<void>((resolve, reject) => {
    fixture.once('error', reject);
    fixture.listen(0, '127.0.0.1', resolve);
  });
  const origin = `http://127.0.0.1:${(fixture.address() as AddressInfo).port}`;
  const script = fileURLToPath(new URL('../scripts/kb-mcp.mjs', import.meta.url).href);
  const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', LANG: process.env.LANG ?? 'C', RAG_SERVICE_KEY: 'fixture-only-key' };
  const transport = new StdioClientTransport({
    command: '/usr/bin/env',
    args: ['node', script, '--fixture-origin', origin],
    cwd: fileURLToPath(new URL('..', import.meta.url).href),
    env,
    stderr: 'pipe',
  });
  const client = new Client({ name: 'knowledge-base-stdio-smoke', version: '1.0.0' });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    expect(tools.map(({ name }) => name)).toEqual(['search_knowledge_base']);
    const resultCall = await client.callTool({ name: 'search_knowledge_base', arguments: { domain: 'legal', query: 'contract terms' } });
    expect(resultCall.isError).toBeUndefined();
    expect((resultCall.structuredContent as { citations: Array<{ file_id: string }> }).citations[0]?.file_id).toBe('file-123');
    expect(requests).toEqual([{ authorization: 'Bearer fixture-only-key', body: { domain: 'legal', query: 'contract terms', top_k: 5 }, project: undefined }]);
  } finally {
    await client.close();
    await new Promise<void>((resolve, reject) => fixture.close((error) => (error ? reject(error) : resolve())));
  }
});
