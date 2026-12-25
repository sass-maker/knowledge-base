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
const MCP_SEARCH_PROJECTION = 'compact_v2';
const MCP_SEARCH_PROJECTION_HEADER = 'X-KB-Search-Projection';
const pageNumber = z.number().int().min(1).max(100);
const fileRevision = z.string().regex(/^[a-f0-9]{64}$/);
const pageOffset = z
  .number()
  .int()
  .min(0)
  .max(512 * 1024);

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
        page: pageNumber,
        revision: fileRevision,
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
    omitted_unverified_page_count: z.number().int().nonnegative().max(200),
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
      payload.omitted_unverified_page_count +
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
  location_kind: z.literal('page'),
  location_label: z.string().max(64),
  page_start: pageNumber,
  page_end: pageNumber,
  revision: fileRevision,
  page_url: z.string().url(),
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
  omittedUnverifiedPageCount: z.number().int().nonnegative().max(200),
  omittedResultLimitCount: z.number().int().nonnegative().max(200),
  candidateLimitReached: z.boolean(),
  truncated: z.boolean(),
});

function hasSearchOmissions(payload, invalidIdCount) {
  return [
    invalidIdCount,
    payload.omitted_ambiguous_pptx_count,
    payload.omitted_ambiguous_parser_count,
    payload.omitted_unmatched_evidence_count,
    payload.omitted_unverified_page_count,
    payload.omitted_result_limit_count,
  ].some((count) => count > 0);
}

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

function hasValidPageFileId(value) {
  return hasValidIdentifier(value) && value !== '.' && value !== '..' && !/[\u0000-\u0020\u007f/\\]/.test(value);
}

function parseCompactRows(values) {
  const rows = [];
  let omittedInvalidIdCount = 0;
  for (const value of values) {
    const parsed = searchHitSchema.safeParse(value);
    if (!parsed.success) throw new InvalidCompactProjectionError();
    const hit = parsed.data;
    if (!hasValidIdentifier(hit.document_id) || !hasValidIdentifier(hit.chunk_id) || !hasValidPageFileId(hit.metadata.file_id)) {
      omittedInvalidIdCount += 1;
      continue;
    }
    rows.push(hit);
  }
  return { rows, omittedInvalidIdCount };
}

function pageUrl(fileId, page, revision, offset = 0) {
  const url = new URL(`/v1/kb/files/${encodeURIComponent(fileId)}/pages/${page}`, KNOWLEDGEBASE_ORIGIN);
  url.searchParams.set('revision', revision);
  if (offset > 0) url.searchParams.set('offset', String(offset));
  return url.href;
}

const pageInput = {
  file_id: z.string().min(1).max(256).refine(hasValidPageFileId),
  page: pageNumber,
  revision: fileRevision,
  offset: pageOffset.default(0),
};
const pageOutput = z
  .object({
    file_id: pageInput.file_id,
    page: pageNumber,
    revision: fileRevision,
    offset: pageOffset,
    text: z.string().max(16_000),
    next_offset: pageOffset.nullable(),
  })
  .strict();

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
  const { page, revision } = hit.metadata;
  const boundedExcerpt = citationExcerpt(hit);
  const label = hit.metadata.filename ?? hit.metadata.source;
  const rawFilename = typeof label === 'string' && label.trim() ? label : null;
  return {
    document_id: hit.document_id,
    chunk_id: hit.chunk_id,
    file_id: fileId,
    filename: rawFilename?.slice(0, 256) ?? null,
    filename_truncated: rawFilename !== null && (rawFilename.length > 256 || hit.metadata.filename_truncated === true),
    location_kind: 'page',
    location_label: `Page ${page}`,
    page_start: page,
    page_end: page,
    revision,
    page_url: pageUrl(fileId, page, revision),
    excerpt: boundedExcerpt.excerpt,
    excerpt_truncated: boundedExcerpt.excerptTruncated,
    score: hit.score,
  };
}

/** @param {{serviceKey?: string, fetchImpl?: typeof fetch, now?: () => Date}} options */
export function createKnowledgeBaseMcp({ serviceKey, fetchImpl = fetch, now = () => new Date() } = {}) {
  const key = typeof serviceKey === 'string' ? serviceKey.trim() : '';
  if (!/^[\x21-\x7e]{1,8192}$/.test(key)) throw new Error('A valid Knowledge Base service key must be supplied by the MCP host.');
  return createServer({ key, fetchImpl, now });
}

function offlineError() {
  return { content: [{ type: 'text', text: 'Private retrieval is disabled during the offline probe.' }], isError: true };
}

function probeCitation() {
  const revision = 'a'.repeat(64);
  const { rows } = parseCompactRows([
    {
      document_id: 'probe',
      chunk_id: 'probe-1',
      chunk_content: 'Offline citation',
      chunk_content_truncated: false,
      score: 1,
      metadata: { file_id: 'probe.pdf', page: 2, revision },
    },
  ]);
  const citation = citationSchema.parse(cite(rows[0]));
  if (citation.excerpt !== 'Offline citation' || citation.page_start !== 2 || citation.revision !== revision) {
    throw new Error('Offline citation check failed.');
  }
  const structuredContent = { ok: true, mode: 'offline', projection: MCP_SEARCH_PROJECTION };
  return { content: [{ type: 'text', text: JSON.stringify(structuredContent) }], structuredContent };
}

function createServer(connection) {
  const endpoint = `${KNOWLEDGEBASE_ORIGIN}/v1/kb/search`;
  const server = new McpServer(
    { name: 'knowledge-base-owner-local-lexical-search', version: '0.1.0' },
    {
      capabilities: { tools: {} },
      instructions: connection
        ? 'Search the owner-local Knowledge Base and read exact PDF pages under the existing service-key tenant scope. Search citations contain only excerpts verified against the current PDF revision. Pass a citation’s file_id, page_start and revision to get_knowledge_base_page to read that page.'
        : 'Offline probe. Only knowledge_base_probe can run. Private retrieval is disabled.',
    },
  );

  server.registerTool(
    'search_knowledge_base',
    {
      title: 'Search Knowledge Base',
      description:
        'Lexically search one domain and return file, page, revision and excerpt citations backed by the current PDF. Results whose location or matching text cannot be verified are counted as omissions. Use get_knowledge_base_page to retrieve the cited text.',
      inputSchema: searchInput,
      outputSchema,
      annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (rawArgs) => {
      if (!connection) return offlineError();
      const { key, fetchImpl, now } = connection;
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
          omittedUnverifiedPageCount: payload.omitted_unverified_page_count,
          omittedResultLimitCount: payload.omitted_result_limit_count,
          candidateLimitReached: payload.candidate_limit_reached,
          truncated:
            payload.data.length > rows.length ||
            hasSearchOmissions(payload, omittedInvalidIdCount) ||
            payload.candidate_limit_reached ||
            citations.some((citation) => citation.excerpt_truncated),
        });
        return { content: [{ type: 'text', text: JSON.stringify(structuredContent) }], structuredContent };
      } catch (error) {
        const message =
          error instanceof ResponseTooLargeError
            ? 'Knowledge Base compact search response exceeded the 1 MB safety limit.'
            : error instanceof CompactProjectionUnavailableError
              ? 'Knowledge Base Worker lacks verified page search support; update the Worker before connecting.'
              : error instanceof InvalidCompactProjectionError
                ? 'Knowledge Base Worker returned an invalid compact search response.'
                : 'Knowledge Base search failed; upstream details are withheld.';
        return { content: [{ type: 'text', text: message }], isError: true };
      }
    },
  );
  server.registerTool(
    'get_knowledge_base_page',
    {
      title: 'Read a Knowledge Base PDF page',
      description:
        'Read the exact PDF page identified by a search citation. Pass next_offset to continue a long page. If the file has changed, search for a new citation.',
      inputSchema: pageInput,
      outputSchema: pageOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ file_id, page, revision, offset }) => {
      if (!connection) return offlineError();
      const { key, fetchImpl } = connection;
      try {
        const response = await fetchImpl(pageUrl(file_id, page, revision, offset), {
          method: 'GET',
          headers: { Accept: 'application/json', Authorization: `Bearer ${key}` },
          redirect: 'error',
          cache: 'no-store',
          signal: AbortSignal.timeout(30_000),
        });
        if (!response.ok) {
          await response.body?.cancel().catch(() => {});
          throw new Error('Page request failed');
        }
        const result = pageOutput.parse(await readJsonBounded(response));
        if (
          result.file_id !== file_id ||
          result.page !== page ||
          result.revision !== revision ||
          result.offset !== offset ||
          (result.next_offset !== null && (result.next_offset <= offset || result.next_offset !== offset + result.text.length))
        ) {
          throw new InvalidCompactProjectionError();
        }
        return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
      } catch {
        return { content: [{ type: 'text', text: 'Knowledge Base page is unavailable. Search again to verify the current revision.' }], isError: true };
      }
    },
  );
  if (!connection) {
    server.registerTool(
      'knowledge_base_probe',
      {
        description: 'Parse and validate a local citation fixture without connecting to the Worker.',
        inputSchema: z.object({}).strict(),
        annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
      },
      probeCitation,
    );
  }
  return server;
}

export async function runKnowledgeBaseMcp({ env = process.env, fetchImpl = fetch, args = [] } = {}) {
  if (args.length && (args.length !== 1 || args[0] !== '--probe')) throw new Error('Expected no arguments or --probe.');
  const server = args.length ? createServer(null) : createKnowledgeBaseMcp({ serviceKey: env.RAG_SERVICE_KEY, fetchImpl });
  await server.connect(new StdioServerTransport());
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runKnowledgeBaseMcp({ args: process.argv.slice(2) }).catch((error) => {
    console.error('Knowledge Base local MCP failed to start; details are withheld.');
    process.exitCode = 1;
  });
}
