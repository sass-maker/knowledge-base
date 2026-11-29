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
  domain: z.string().trim().min(1).max(1_000),
  query: z.string().trim().min(1).max(1_000),
  top_k: z.number().int().min(1).max(MAX_SEARCH_RESULTS).default(5),
};

const citationSchema = z.object({
  document_id: z.string(),
  chunk_id: z.string(),
  file_id: z.string().min(1).max(256),
  filename: z.string().max(256).nullable(),
  filename_truncated: z.boolean(),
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
  const parsed = typeof value === 'number' || typeof value === 'string' ? Number(value) : NaN;
  const truncated = Math.trunc(parsed);
  return Number.isSafeInteger(truncated) && Number.isFinite(parsed) ? Math.max(1, truncated) : fallback;
}

function cite(hit) {
  const fileId = hit.metadata.file_id;
  const raw = hit.chunk_content.trim();
  if (typeof fileId !== 'string' || !fileId.trim() || fileId.length > 256 || !raw) return null;
  const pageStart = pageNumber(hit.metadata.page_start ?? hit.metadata.page, 1);
  const pageEnd = Math.max(pageStart, pageNumber(hit.metadata.page_end ?? hit.metadata.page, pageStart));
  const label = hit.metadata.filename ?? hit.metadata.source;
  const rawFilename = typeof label === 'string' && label.trim() ? label : null;
  return {
    document_id: hit.document_id,
    chunk_id: hit.chunk_id,
    file_id: fileId,
    filename: rawFilename?.slice(0, 256) ?? null,
    filename_truncated: rawFilename !== null && rawFilename.length > 256,
    page_start: pageStart,
    page_end: pageEnd,
    excerpt: raw.slice(0, MAX_EXCERPT_CHARS),
    excerpt_truncated: raw.length > MAX_EXCERPT_CHARS,
    score: hit.score,
  };
}

/** @param {{serviceKey?: string, fetchImpl?: typeof fetch, now?: () => Date}} options */
export function createKnowledgeBaseMcp({ serviceKey, fetchImpl = fetch, now = () => new Date() } = {}) {
  const key = typeof serviceKey === 'string' ? serviceKey.trim() : '';
  if (!/^[\x21-\x7e]{1,8192}$/.test(key)) throw new Error('A valid Knowledge Base service key must be supplied by the MCP host.');
  const endpoint = `${KNOWLEDGEBASE_ORIGIN}/v1/kb/search`;
  const server = new McpServer(
    { name: 'knowledge-base-owner-local-lexical-search', version: '0.1.0' },
    {
      capabilities: { tools: {} },
      instructions:
        'Owner-local Knowledge Base search. Calls only the fixed authenticated POST /v1/kb/search using the existing service-key tenant boundary and lexical retrieval only. No project override, ingestion, answer generation, session, trace, semantic, or inference tools are exposed. The Worker retains query results and lexical chunks in per-isolate memory caches; this connector does not request durable shared-cache writes. Strict cache-free behavior requires a Worker route policy that bypasses both in-memory caches. Returns only records with a source file_id and a bounded cited excerpt; source records without a file ID or excerpt are withheld. Excerpts are truncated at 1,600 characters and display labels at 256 characters when needed.',
    },
  );

  server.registerTool(
    'search_knowledge_base',
    {
      title: 'Search Knowledge Base',
      description:
        'Lexically search one domain under the caller service key’s tenant scope. The Worker may retain the query result and indexed chunks in per-isolate memory caches; it does not request durable shared-cache writes. It does not invoke embeddings, reserve Vectorize quota, create answer traces, or run inference. Returns bounded citations with source file ID, page range, and excerpt; uncited results are withheld.',
      inputSchema: searchInput,
      outputSchema,
      annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (rawArgs) => {
      const args = rawArgs;
      const body = {
        domain: args.domain,
        query: args.query,
        top_k: args.top_k ?? 5,
        mode: 'lexical',
      };
      try {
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
        if (!response.ok) throw new Error('upstream failure');
        const payload = z.object({ data: z.array(searchHitSchema).max(50) }).parse(await readJsonBounded(response));
        const rows = payload.data.slice(0, body.top_k);
        const citations = rows.map(cite).filter((citation) => citation !== null);
        const structuredContent = outputSchema.parse({
          source: { service: 'Knowledge Base', url: endpoint, retrievedAt: now().toISOString() },
          domain: body.domain,
          query: body.query,
          citations,
          retrievedCount: rows.length,
          omittedUncitedCount: rows.length - citations.length,
          truncated: payload.data.length > rows.length || citations.some((citation) => citation.excerpt_truncated),
        });
        return { content: [{ type: 'text', text: JSON.stringify(structuredContent) }], structuredContent };
      } catch {
        return { content: [{ type: 'text', text: 'Knowledge Base search failed; upstream details are withheld.' }], isError: true };
      }
    },
  );
  return server;
}

export async function runKnowledgeBaseMcp({ env = process.env, fetchImpl = fetch } = {}) {
  const serviceKey = env.RAG_SERVICE_KEY;
  const server = createKnowledgeBaseMcp({
    serviceKey,
    fetchImpl,
  });
  await server.connect(new StdioServerTransport());
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runKnowledgeBaseMcp().catch((error) => {
    console.error('Knowledge Base local MCP failed to start; details are withheld.');
    process.exitCode = 1;
  });
}
