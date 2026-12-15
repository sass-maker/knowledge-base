import { sha256Hex } from './app-utils';
import type { FileRecord, MetadataRepository } from './kb-metadata-repository';
import type { Env } from './types';
import { MAX_VERIFIED_PDF_BYTES } from './verified-pdf-limits';

const MAX_SEARCH_FILES = 4;
const MAX_SEARCH_FILE_LOOKUPS = 12;
export const MAX_PAGE_RESPONSE_CHARS = 16_000;
export const VERIFIED_PDF_REVISION_PATTERN = /^[a-f0-9]{64}$/;

export interface VerifiedPdf {
  fileId: string;
  filename: string;
  revision: string;
  pages: readonly string[];
}

function canVerifyPdf(file: FileRecord, tenant: string, domain?: string): boolean {
  return (
    file.project === tenant &&
    (domain === undefined || file.domain === domain) &&
    file.status === 'ready' &&
    (file.mime === 'application/pdf' || file.filename.toLowerCase().endsWith('.pdf')) &&
    Number.isSafeInteger(file.bytes) &&
    file.bytes > 0 &&
    file.bytes <= MAX_VERIFIED_PDF_BYTES &&
    VERIFIED_PDF_REVISION_PATTERN.test(file.content_hash)
  );
}

export async function loadVerifiedPdf(
  env: Env,
  repository: MetadataRepository,
  tenant: string,
  fileId: string,
  expected?: { domain?: string; revision?: string },
): Promise<VerifiedPdf | null> {
  const file = await repository.getFile(tenant, fileId);
  if (!file || !canVerifyPdf(file, tenant, expected?.domain)) return null;
  if (expected?.revision !== undefined && file.content_hash !== expected.revision) return null;
  return verifyStoredPdf(env, repository, file);
}

async function verifyStoredPdf(env: Env, repository: MetadataRepository, file: FileRecord): Promise<VerifiedPdf | null> {
  const object = await env.RAW_DOCS?.get(file.object_key);
  if (!object || object.size !== file.bytes) return null;
  const bytes = await object.arrayBuffer();
  if (bytes.byteLength !== file.bytes || (await sha256Hex(bytes)) !== file.content_hash) return null;

  const { extractVerifiedPdfPages } = await import('./verified-pdf-text');
  const pages = await extractVerifiedPdfPages(bytes);
  if (!pages) return null;

  // An ingest, replacement or deletion may have changed the tenant's source while extraction ran.
  const current = await repository.getFile(file.project, file.id);
  if (!current || !canVerifyPdf(current, file.project, file.domain) || current.content_hash !== file.content_hash || current.object_key !== file.object_key) {
    return null;
  }
  return { fileId: file.id, filename: current.filename, revision: file.content_hash, pages };
}

export function createPdfEvidenceLookup(env: Env, repository: MetadataRepository, tenant: string, domain: string) {
  const documents = new Map<string, VerifiedPdf | null>();
  let checked = 0;
  return async (fileId: string): Promise<VerifiedPdf | null> => {
    const prior = documents.get(fileId);
    if (prior !== undefined) return prior;
    if (checked >= MAX_SEARCH_FILES || documents.size >= MAX_SEARCH_FILE_LOOKUPS) return null;
    const file = await repository.getFile(tenant, fileId);
    let document = null;
    if (file && canVerifyPdf(file, tenant, domain)) {
      checked += 1;
      document = await verifyStoredPdf(env, repository, file);
    }
    documents.set(fileId, document);
    return document;
  };
}
