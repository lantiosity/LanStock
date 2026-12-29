export const DEFAULT_UPLOAD_TOTAL_TIMEOUT_MS: number;
export const DEFAULT_UPLOAD_IDLE_TIMEOUT_MS: number;
export const DEFAULT_DOWNLOAD_TOTAL_TIMEOUT_MS: number;
export const DEFAULT_DOWNLOAD_IDLE_TIMEOUT_MS: number;

export interface UploadProgress {
  sent: number;
  total: number;
  percent: number;
}

export interface MultipartUploadOptions {
  url: string;
  token: string;
  filePath: string;
  fileName: string;
  totalTimeoutMs?: number;
  idleTimeoutMs?: number;
  onProgress?: (progress: UploadProgress) => void;
}

export interface MultipartUploadResult {
  status: number;
  body: string;
}

export function describeUploadError(error: unknown): string;
export function uploadMultipartFile(options: MultipartUploadOptions): Promise<MultipartUploadResult>;
export function runWithConcurrency<T>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<void>
): Promise<void>;

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface LoggerLike {
  info?: (message: string) => void;
  warn?: (message: string) => void;
}

export function hashFile(filePath: string): Promise<string>;
export function normalizeSha256(value: unknown): string;
export function parseSha256Sums(text: string): Map<string, string>;
export function isGithubAssetUrl(value: unknown): boolean;
export function isReleaseAssetName(name: string): boolean;

export interface CollectReleaseFilesResult {
  files: Map<string, string>;
  legacyCacheDirs: string[];
  duplicates: string[];
}

export function collectReleaseFiles(releaseDir: string): Promise<CollectReleaseFilesResult>;

export interface VerifyFileResult {
  ok: boolean;
  actualSize: number;
  actualSha256: string;
  reason: string;
}

export function verifyFileAgainstExpected(
  filePath: string,
  expected?: { size?: number; sha256?: string }
): Promise<VerifyFileResult>;

export interface RemoteHashResult {
  size: number;
  sha256: string;
}

export function hashRemoteContent(options: {
  url: string;
  headers?: Record<string, string>;
  fetchImpl?: FetchLike;
  totalTimeoutMs?: number;
  idleTimeoutMs?: number;
  maxBytes?: number;
  label?: string;
}): Promise<RemoteHashResult>;

export function fetchGithubTextAsset(options: {
  url: string;
  expectedSize?: number;
  expectedSha256?: string;
  maxBytes?: number;
  timeoutMs?: number;
  fetchImpl?: FetchLike;
  label?: string;
}): Promise<string>;

export function downloadVerifiedFile(options: {
  url: string;
  filePath: string;
  expectedSize: number;
  expectedSha256: string;
  fetchImpl?: FetchLike;
  totalTimeoutMs?: number;
  idleTimeoutMs?: number;
}): Promise<RemoteHashResult>;

export interface GitHubAssetLike {
  name?: string;
  size?: number;
  digest?: string | null;
  browser_download_url?: string;
}

export interface GitHubReleaseLike {
  assets?: GitHubAssetLike[];
}

export type AssetDigestSource =
  | ''
  | 'github-digest'
  | 'github-sha256sums'
  | 'local-manifest+sums'
  | 'local-manifest'
  | 'local-sha256sums'
  | 'local-metadata-anchor';

export type AssetLocalStatus = 'missing' | 'candidate' | 'size-mismatch' | 'no-checksum';

export interface AssetPlanEntry {
  name: string;
  size: number;
  sha256: string;
  digestSource: AssetDigestSource;
  url: string;
  localPath: string;
  localSize: number;
  localStatus: AssetLocalStatus;
  trusted: boolean;
  problem: string;
}

export function buildAssetPlan(options?: {
  githubRelease?: GitHubReleaseLike | null;
  localFiles?: Map<string, string>;
  releaseDir?: string;
  tag?: string;
  fetchImpl?: FetchLike;
  log?: LoggerLike;
}): Promise<AssetPlanEntry[]>;

export interface VerifiedAssetSource {
  path: string;
  origin: 'local' | 'github';
  size: number;
  sha256: string;
}

export function resolveVerifiedAssetSource(
  asset: AssetPlanEntry,
  options?: { downloadDir?: string; fetchImpl?: FetchLike; log?: LoggerLike }
): Promise<VerifiedAssetSource>;

export interface GiteeAttachmentLike {
  id?: string | number;
  name?: string;
  size?: number | string;
  browser_download_url?: string;
  sha256?: string;
  digest?: string;
  checksum?: string;
  hash?: string;
  [key: string]: unknown;
}

export function attachmentSize(attachment: GiteeAttachmentLike | null | undefined): number;
export function attachmentDigest(attachment: GiteeAttachmentLike | null | undefined): string;

export type AttachmentVerdict =
  | { action: 'skip' | 'replace'; verification: 'size' | 'digest' | 'sha256' | 'none'; reason: string };

export function evaluateGiteeAttachment(
  attachment: GiteeAttachmentLike | null | undefined,
  expected: { name?: string; size: number; sha256: string },
  options?: { downloadHash?: (attachment: GiteeAttachmentLike) => Promise<RemoteHashResult> }
): Promise<AttachmentVerdict>;

export interface SyncGiteeAssetOptions {
  asset: AssetPlanEntry;
  attachments?: GiteeAttachmentLike[];
  downloadHash?: (attachment: GiteeAttachmentLike) => Promise<RemoteHashResult>;
  deleteAttachment?: (attachment: GiteeAttachmentLike) => Promise<void>;
  resolveSource?: (asset: AssetPlanEntry) => Promise<VerifiedAssetSource>;
  upload?: (asset: AssetPlanEntry, localPath: string) => Promise<void>;
  log?: LoggerLike;
}

export type SyncGiteeAssetResult =
  | { status: 'skipped'; kept: GiteeAttachmentLike }
  | { status: 'uploaded'; source: VerifiedAssetSource };

export function syncGiteeAsset(options: SyncGiteeAssetOptions): Promise<SyncGiteeAssetResult>;

export function verifyGiteeAttachmentsAfterUpload(options: {
  assets?: AssetPlanEntry[];
  attachments?: GiteeAttachmentLike[];
  downloadHash?: (attachment: GiteeAttachmentLike) => Promise<RemoteHashResult>;
  log?: LoggerLike;
}): Promise<string[]>;
