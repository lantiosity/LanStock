export const DEFAULT_UPLOAD_TOTAL_TIMEOUT_MS: number;
export const DEFAULT_UPLOAD_IDLE_TIMEOUT_MS: number;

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
