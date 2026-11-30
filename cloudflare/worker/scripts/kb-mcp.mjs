import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';

export const KNOWLEDGEBASE_ORIGIN = 'https://knowledgebase.sarthakagrawal927.workers.dev';
export const MAX_SEARCH_RESULTS = 10;
export const MAX_RESPONSE_BYTES = 1_000_000;
const MAX_EXCERPT_CHARS = 1_600;
const MAX_COMPACT_CANDIDATES = 200;
const MCP_SEARCH_PROJECTION = 'compact_v1';
const MCP_SEARCH_PROJECTION_HEADER = 'X-KB-Search-Projection';

const searchHitSchema = z
  .object({
    document_id: z.string(),
    chunk_id: z.string(),
    chunk_content: z.string().min(1).max(640),
    chunk_content_truncated: z.boolean(),
    score: z.number().finite(),
    metadata: z
      .object({
        file_id: z.string().optional(),
        filename: z.string().min(1).max(256).optional(),
        filename_truncated: z.boolean().optional(),
      })
      .strict(),
  })
  .strict();

const compactSearchPayloadSchema = z
  .object({
    mcp_projection: z.literal(MCP_SEARCH_PROJECTION),
    data: z.array(searchHitSchema).max(MAX_SEARCH_RESULTS),
    omitted_invalid_id_count: z.number().int().nonnegative().max(200),
    omitted_ambiguous_pptx_count: z.number().int().nonnegative().max(200),
    omitted_ambiguous_parser_count: z.number().int().nonnegative().max(200),
    omitted_unmatched_evidence_count: z.number().int().nonnegative().max(200),
    omitted_result_limit_count: z.number().int().nonnegative().max(200),
    candidate_limit_reached: z.boolean(),
  })
  .strict()
  .superRefine((payload, context) => {
    const reportedCandidates =
      payload.data.length +
      payload.omitted_invalid_id_count +
      payload.omitted_ambiguous_pptx_count +
      payload.omitted_ambiguous_parser_count +
      payload.omitted_unmatched_evidence_count +
      payload.omitted_result_limit_count;
    if (reportedCandidates > MAX_COMPACT_CANDIDATES) {
      context.addIssue({ code: 'custom', message: 'compact candidate counts exceed the Worker bound' });
    }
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
  location_kind: z.literal('unknown'),
  location_label: z.string().max(64),
  page_start: z.number().int().positive().nullable(),
  page_end: z.number().int().positive().nullable(),
  slide_number: z.number().int().positive().nullable(),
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
  omittedInvalidIdCount: z
    .number()
    .int()
    .nonnegative()
    .max(250)
    .describe('Search hits withheld because document, chunk, or source-file identifiers were missing or oversized.'),
  omittedAmbiguousPptxCount: z
    .number()
    .int()
    .nonnegative()
    .max(200)
    .describe('Prefilter candidate rows skipped because PPTX parser text cannot be reliably separated from authored text.'),
  omittedAmbiguousParserCount: z.number().int().nonnegative().max(200),
  omittedUnmatchedEvidenceCount: z.number().int().nonnegative().max(200),
  omittedResultLimitCount: z.number().int().nonnegative().max(200),
  candidateLimitReached: z.boolean(),
  truncated: z.boolean(),
});

async function readJsonBounded(response, maximumBytes = MAX_RESPONSE_BYTES) {
  if (!response.body) throw new InvalidCompactProjectionError();
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maximumBytes) {
        await reader.cancel().catch(() => {});
        throw new ResponseTooLargeError();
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
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new InvalidCompactProjectionError();
  }
}

class CompactProjectionUnavailableError extends Error {}
class ResponseTooLargeError extends Error {}
class InvalidCompactProjectionError extends Error {}

function hasValidIdentifier(value) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 256;
}

function parseCompactRows(values) {
  const rows = [];
  let omittedInvalidIdCount = 0;
  for (const value of values) {
    const parsed = searchHitSchema.safeParse(value);
    if (!parsed.success) throw new InvalidCompactProjectionError();
    const hit = parsed.data;
    if (!hasValidIdentifier(hit.document_id) || !hasValidIdentifier(hit.chunk_id) || !hasValidIdentifier(hit.metadata.file_id)) {
      omittedInvalidIdCount += 1;
      continue;
    }
    rows.push(hit);
  }
  return { rows, omittedInvalidIdCount };
}

function citationLocation() {
  return {
    locationKind: 'unknown',
    locationLabel: 'Exact page or slide unavailable',
    pageStart: null,
    pageEnd: null,
    slideNumber: null,
  };
}

function citationExcerpt(hit) {
  const excerpt = hit.chunk_content.trim();
  return {
    excerpt: excerpt.slice(0, MAX_EXCERPT_CHARS),
    excerptTruncated: hit.chunk_content_truncated || excerpt.length > MAX_EXCERPT_CHARS,
  };
}

function cite(hit) {
  const fileId = hit.metadata.file_id;
  const raw = hit.chunk_content.trim();
  if (typeof fileId !== 'string' || !fileId.trim() || fileId.length > 256 || !raw) return null;
  const location = citationLocation();
  const boundedExcerpt = citationExcerpt(hit);
  const label = hit.metadata.filename ?? hit.metadata.source;
  const rawFilename = typeof label === 'string' && label.trim() ? label : null;
  return {
    document_id: hit.document_id,
    chunk_id: hit.chunk_id,
    file_id: fileId,
    filename: rawFilename?.slice(0, 256) ?? null,
    filename_truncated: rawFilename !== null && (rawFilename.length > 256 || hit.metadata.filename_truncated === true),
    location_kind: location.locationKind,
    location_label: location.locationLabel,
    page_start: location.pageStart,
    page_end: location.pageEnd,
    slide_number: location.slideNumber,
    excerpt: boundedExcerpt.excerpt,
    excerpt_truncated: boundedExcerpt.excerptTruncated,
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
        'Owner-local Knowledge Base search. Calls only the fixed authenticated POST /v1/kb/search using the existing service-key tenant boundary and lexical retrieval only. No project override, ingestion, answer generation, session, trace, semantic, or inference tools are exposed. Lexical retrieval uses the Worker query-result cache; it does not use the separate lexical-chunk cache or durable shared query cache. The MCP requests the compact_v1 Worker projection. Strict cache-free behavior requires a Worker route policy that bypasses the query-result cache. Returns bounded source citations; exact PDF page and presentation slide locations are omitted without verified provenance. Ambiguous PPTX, PDF/table, and XLSX candidates, invalid-ID rows, and results without a scorer-matched excerpt are omitted and counted.',
    },
  );

  server.registerTool(
    'search_knowledge_base',
    {
      title: 'Search Knowledge Base',
      description:
        'Lexically search one domain under the caller service key’s tenant scope using the Worker’s compact_v1 projection. The Worker may retain the query result in its per-isolate query-result cache; this search does not invoke embeddings, reserve Vectorize quota, create answer traces, or write the durable shared query cache. Returns bounded citations with source file ID and a scorer-match-centered excerpt. Exact page or slide locations are unavailable until their provenance is verified; ambiguous PPTX, PDF/table, and XLSX results, results without a scored token in the bounded excerpt, and results with invalid identifiers are safely omitted and counted.',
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
        mcp_projection: MCP_SEARCH_PROJECTION,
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
        if (!response.ok) {
          await response.body?.cancel().catch(() => {});
          throw new Error('upstream failure');
        }
        if (response.headers.get(MCP_SEARCH_PROJECTION_HEADER) !== MCP_SEARCH_PROJECTION) {
          await response.body?.cancel().catch(() => {});
          throw new CompactProjectionUnavailableError();
        }
        const rawPayload = await readJsonBounded(response);
        const parsedPayload = compactSearchPayloadSchema.safeParse(rawPayload);
        if (!parsedPayload.success) throw new InvalidCompactProjectionError();
        const payload = parsedPayload.data;
        if (payload.mcp_projection !== response.headers.get(MCP_SEARCH_PROJECTION_HEADER)) throw new InvalidCompactProjectionError();
        const parsedRows = parseCompactRows(payload.data);
        const rows = parsedRows.rows.slice(0, body.top_k);
        const citations = rows.map(cite).filter((citation) => citation !== null);
        const omittedInvalidIdCount = payload.omitted_invalid_id_count + parsedRows.omittedInvalidIdCount;
        const structuredContent = outputSchema.parse({
          source: { service: 'Knowledge Base', url: endpoint, retrievedAt: now().toISOString() },
          domain: body.domain,
          query: body.query,
          citations,
          retrievedCount: rows.length,
          omittedUncitedCount: rows.length - citations.length,
          omittedInvalidIdCount,
          omittedAmbiguousPptxCount: payload.omitted_ambiguous_pptx_count,
          omittedAmbiguousParserCount: payload.omitted_ambiguous_parser_count,
          omittedUnmatchedEvidenceCount: payload.omitted_unmatched_evidence_count,
          omittedResultLimitCount: payload.omitted_result_limit_count,
          candidateLimitReached: payload.candidate_limit_reached,
          truncated:
            payload.data.length > rows.length ||
            omittedInvalidIdCount > 0 ||
            payload.omitted_ambiguous_pptx_count > 0 ||
            payload.omitted_ambiguous_parser_count > 0 ||
            payload.omitted_unmatched_evidence_count > 0 ||
            payload.omitted_result_limit_count > 0 ||
            payload.candidate_limit_reached ||
            citations.some((citation) => citation.excerpt_truncated),
        });
        return { content: [{ type: 'text', text: JSON.stringify(structuredContent) }], structuredContent };
      } catch (error) {
        const message =
          error instanceof ResponseTooLargeError
            ? 'Knowledge Base compact search response exceeded the 1 MB safety limit.'
            : error instanceof CompactProjectionUnavailableError
              ? 'Knowledge Base Worker lacks compact lexical search support; update the Worker before connecting.'
              : error instanceof InvalidCompactProjectionError
                ? 'Knowledge Base Worker returned an invalid compact search response.'
                : 'Knowledge Base search failed; upstream details are withheld.';
        return { content: [{ type: 'text', text: message }], isError: true };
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
