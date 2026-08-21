export const JOB_STATUSES = [
  "queued",
  "resolving",
  "downloading",
  "paused",
  "completed",
  "failed",
  "cancelled",
] as const;

export type JobStatus = (typeof JOB_STATUSES)[number];
export type JobKind = "http" | "torrent";

export interface JobFile {
  index: number;
  name: string;
  relativePath: string;
  size: number;
  mediaType: string;
}

export interface DownloadJob {
  id: string;
  kind: JobKind;
  name: string;
  source: string;
  sourceDisplay: string;
  status: JobStatus;
  createdAt: string;
  updatedAt: string;
  completedAt?: string | undefined;
  progress: number;
  downloadedBytes: number;
  totalBytes: number;
  downloadSpeed: number;
  uploadSpeed: number;
  error?: string | undefined;
  outputDirectory: string;
  files: JobFile[];
  metaPath?: string | undefined;
  contentType?: string | undefined;
  etag?: string | undefined;
  lastModified?: string | undefined;
}

export interface PersistedState {
  version: 1;
  jobs: DownloadJob[];
}

export interface PublicConfig {
  host: string;
  port: number;
  maxConcurrent: number;
  allowPrivateNetworks: boolean;
  maxDownloadBytes: number;
  authenticationEnabled: boolean;
}
