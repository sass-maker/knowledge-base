import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';

export const KNOWLEDGEBASE_ORIGIN = 'https://knowledgebase.sarthakagrawal927.workers.dev';
export const MAX_SEARCH_RESULTS = 10;
export const MAX_RESPONSE_BYTES = 1_000_000;
const MAX_EXCERPT_CHARS = 1_600;

const searchHitSchema = z.object({
  document_id: z.string().min(1).max(256),
  chunk_id: z.string().min(1).max(256),
  chunk_content: z.string().max(100_000),
  score: z.number().finite(),
  metadata: z.record(z.string(), z.unknown()),
});

const searchInput = {
  domain: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/),
  query: z.string().trim().min(1).max(1_000),
  top_k: z.number().int().min(1).max(MAX_SEARCH_RESULTS).default(5),
  mode: z.enum(['auto', 'semantic', 'lexical', 'hybrid']).optional(),
};

const citationSchema = z.object({
  document_id: z.string(),
  chunk_id: z.string(),
  file_id: z.string().min(1),
  filename: z.string().nullable(),
  page_start: z.number().int().positive(),
  page_end: z.number().int().positive(),
  excerpt: z.string().min(1).max(MAX_EXCERPT_CHARS),
  excerpt_truncated: z.boolean(),
  score: z.number().finite(),
});

const outputSchema = z.object({
  source: z.object({ service: z.literal('Knowledge Base'), url: z.string().url(), retrievedAt: z.string().datetime() }),
  domain: z.string(),
  query: z.string(),
  citations: z.array(citationSchema).max(MAX_SEARCH_RESULTS),
  retrievedCount: z.number().int().nonnegative().max(MAX_SEARCH_RESULTS),
  omittedUncitedCount: z.number().int().nonnegative().max(MAX_SEARCH_RESULTS),
  truncated: z.boolean(),
});

function fixtureOrigin(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('Invalid local fixture origin.');
  }
  const local = url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (!local || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Test fixture origin must be a plain loopback HTTP origin.');
  }
  return url.origin;
}

function resolveOrigin(baseUrl, allowLocalFixture) {
  if (baseUrl === KNOWLEDGEBASE_ORIGIN) return baseUrl;
  if (allowLocalFixture) return fixtureOrigin(baseUrl);
  throw new Error('Knowledge Base origin is fixed; only tests may inject a loopback fixture.');
}

async function readJsonBounded(response, maximumBytes = MAX_RESPONSE_BYTES) {
  if (!response.body) throw new Error('Knowledge Base returned an empty response.');
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maximumBytes) {
        await reader.cancel();
        throw new Error('Knowledge Base response exceeded the 1 MB bound.');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return JSON.parse(new TextDecoder().decode(bytes));
}

function pageNumber(value, fallback) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function cite(hit) {
  const fileId = hit.metadata.file_id;
  const raw = hit.chunk_content.trim();
  if (typeof fileId !== 'string' || !fileId.trim() || !raw) return null;
  const pageStart = pageNumber(hit.metadata.page_start, pageNumber(hit.metadata.page, 1));
  const pageEnd = Math.max(pageStart, pageNumber(hit.metadata.page_end, pageStart));
  return {
    document_id: hit.document_id,
    chunk_id: hit.chunk_id,
    file_id: fileId,
    filename: typeof hit.metadata.filename === 'string' ? hit.metadata.filename : typeof hit.metadata.source === 'string' ? hit.metadata.source : null,
    page_start: pageStart,
    page_end: pageEnd,
    excerpt: raw.slice(0, MAX_EXCERPT_CHARS),
    excerpt_truncated: raw.length > MAX_EXCERPT_CHARS,
    score: hit.score,
  };
}

/** @param {{serviceKey?: string, baseUrl?: string, allowLocalFixture?: boolean, fetchImpl?: typeof fetch, now?: () => Date}} options */
export function createKnowledgeBaseMcp({
  serviceKey,
  baseUrl = KNOWLEDGEBASE_ORIGIN,
  allowLocalFixture = false,
  fetchImpl = fetch,
  now = () => new Date(),
} = {}) {
  const key = typeof serviceKey === 'string' ? serviceKey.trim() : '';
  if (!key || key.length > 8_192) throw new Error('A Knowledge Base service key must be supplied by the MCP host.');
  const origin = resolveOrigin(baseUrl, allowLocalFixture);
  const endpoint = `${origin}/v1/kb/search`;
  const server = new McpServer(
    { name: 'knowledge-base-owner-local-readonly', version: '0.1.0' },
    {
      capabilities: { tools: {} },
      instructions:
        'Owner-local, read-only Knowledge Base search. Calls only the fixed authenticated POST /v1/kb/search using the existing service-key tenant boundary. No project override, ingestion, answer generation, session, trace, or inference tools are exposed. Returns only records with a source file_id and a bounded cited excerpt; source records without a file ID or excerpt are withheld. The source excerpt is truncated at 1,600 characters when needed.',
    },
  );

  server.registerTool(
    'search_knowledge_base',
    {
      title: 'Search Knowledge Base',
      description:
        'Search one domain under the caller service key’s tenant scope. Returns only bounded citations containing source file ID, page range, and excerpt. Results lacking a file ID or excerpt are withheld. This read-only tool does not create answer traces or invoke inference.',
      inputSchema: searchInput,
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (rawArgs) => {
      const args = rawArgs;
      const body = {
        domain: args.domain,
        query: args.query,
        top_k: args.top_k ?? 5,
        ...(args.mode === undefined ? {} : { mode: args.mode }),
      };
      const response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${key}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) throw new Error(`Knowledge Base search failed (HTTP ${response.status}).`);
      const payload = z.object({ data: z.array(searchHitSchema).max(50) }).parse(await readJsonBounded(response));
      const rows = payload.data.slice(0, body.top_k);
      const citations = rows.map(cite).filter((citation) => citation !== null);
      return {
        content: [{ type: 'text', text: `Knowledge Base: returned ${citations.length} cited result${citations.length === 1 ? '' : 's'}.` }],
        structuredContent: outputSchema.parse({
          source: { service: 'Knowledge Base', url: endpoint, retrievedAt: now().toISOString() },
          domain: body.domain,
          query: body.query,
          citations,
          retrievedCount: rows.length,
          omittedUncitedCount: rows.length - citations.length,
          truncated: payload.data.length > rows.length || citations.some((citation) => citation.excerpt_truncated),
        }),
      };
    },
  );
  return server;
}

function fixtureArgument(args) {
  const index = args.indexOf('--fixture-origin');
  if (index === -1) return undefined;
  if (index !== args.length - 2) throw new Error('Use --fixture-origin with one loopback URL.');
  return args[index + 1];
}

export async function runKnowledgeBaseMcp({ args = process.argv.slice(2), env = process.env, fetchImpl = fetch } = {}) {
  const fixture = fixtureArgument(args);
  const serviceKey = env.RAG_SERVICE_KEY;
  const server = createKnowledgeBaseMcp({
    serviceKey,
    ...(fixture ? { baseUrl: fixture, allowLocalFixture: true } : {}),
    fetchImpl,
  });
  await server.connect(new StdioServerTransport());
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runKnowledgeBaseMcp().catch((error) => {
    console.error('Knowledge Base local MCP failed to start.', error instanceof Error ? error.message : 'unknown error');
    process.exitCode = 1;
  });
}
