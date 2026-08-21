import { lookup as dnsLookup } from "node:dns";
import { createWriteStream } from "node:fs";
import { mkdir, rename, stat, truncate } from "node:fs/promises";
import type { LookupFunction } from "node:net";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { Agent, request, type Dispatcher } from "undici";
import type { AppConfig } from "./config.js";
import { mediaTypeFor } from "./media.js";
import {
  assertSafeRemoteUrl,
  fileNameFromContentDisposition,
  isPublicIp,
  safeResolve,
  sanitizeFileName,
  UnsafeUrlError,
} from "./security.js";
import type { DownloadJob, JobFile } from "./types.js";

const MAX_REDIRECTS = 5;

const safeLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, { all: true, verbatim: true, family: options.family }, (error, addresses) => {
    if (error) {
      callback(error, []);
      return;
    }
    const unsafe = addresses.find((record) => !isPublicIp(record.address));
    if (unsafe) {
      const blocked = new UnsafeUrlError(`Private or special-use network address blocked: ${unsafe.address}`) as NodeJS.ErrnoException;
      blocked.code = "EACCES";
      callback(blocked, []);
      return;
    }
    if (options.all) callback(null, addresses);
    else {
      const first = addresses[0];
      if (!first) callback(new Error("Hostname did not resolve"), []);
      else callback(null, first.address, first.family);
    }
  });
};

const publicNetworkDispatcher = new Agent({ connect: { lookup: safeLookup } });

export interface DownloadProgress {
  name?: string;
  contentType?: string;
  etag?: string;
  lastModified?: string;
  downloadedBytes: number;
  totalBytes: number;
  downloadSpeed: number;
  progress: number;
  files?: JobFile[];
}

export interface HttpDownloadResult extends DownloadProgress {
  file: JobFile;
}

type ProgressCallback = (progress: DownloadProgress) => Promise<void>;

function firstHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

async function requestFollowingSafeRedirects(
  initial: URL,
  config: AppConfig,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<Dispatcher.ResponseData> {
  let url = initial;
  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
    await assertSafeRemoteUrl(url, config.allowPrivateNetworks);
    const response = await request(url, {
      method: "GET",
      headers,
      headersTimeout: 30_000,
      bodyTimeout: 0,
      signal,
      ...(config.allowPrivateNetworks ? {} : { dispatcher: publicNetworkDispatcher }),
    });
    if (![301, 302, 303, 307, 308].includes(response.statusCode)) return response;

    const location = firstHeader(response.headers.location);
    await response.body.dump();
    if (!location) throw new Error("Download server returned a redirect without a destination");
    if (redirects === MAX_REDIRECTS) throw new Error(`Download exceeded ${MAX_REDIRECTS} redirects`);
    url = new URL(location, url);
  }
  throw new Error("Download redirect limit reached");
}

function parseLength(value: string | string[] | undefined): number {
  const text = firstHeader(value);
  if (!text) return 0;
  const parsed = Number.parseInt(text, 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}

function parseContentRangeTotal(value: string | string[] | undefined): number {
  const match = /\/([0-9]+)$/.exec(firstHeader(value) ?? "");
  return match?.[1] ? Number.parseInt(match[1], 10) : 0;
}

export async function downloadHttp(
  job: DownloadJob,
  config: AppConfig,
  signal: AbortSignal,
  onProgress: ProgressCallback,
): Promise<HttpDownloadResult> {
  const sourceUrl = await assertSafeRemoteUrl(job.source, config.allowPrivateNetworks);
  const outputDirectory = safeResolve(config.downloadDir, job.outputDirectory);
  await mkdir(outputDirectory, { recursive: true });

  const existingFile = job.files[0];
  let chosenName = existingFile?.name;
  let partialPath = chosenName ? safeResolve(outputDirectory, `${chosenName}.part`) : path.join(outputDirectory, "download.part");
  let offset = 0;
  try {
    offset = (await stat(partialPath)).size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  const headers: Record<string, string> = {
    "accept-encoding": "identity",
    "user-agent": "OpenDebrid/0.1 (+https://github.com/milobeans/opendebrid)",
  };
  if (offset > 0) {
    headers.range = `bytes=${offset}-`;
    const validator = job.etag ?? job.lastModified;
    if (validator) headers["if-range"] = validator;
  }

  const response = await requestFollowingSafeRedirects(sourceUrl, config, headers, signal);
  if (response.statusCode === 416 && offset > 0 && job.totalBytes === offset) {
    chosenName ??= "download.bin";
    const finalPath = safeResolve(outputDirectory, chosenName);
    await rename(partialPath, finalPath);
    const file: JobFile = {
      index: 0,
      name: chosenName,
      relativePath: chosenName,
      size: offset,
      mediaType: job.contentType ?? mediaTypeFor(chosenName),
    };
    return { downloadedBytes: offset, totalBytes: offset, downloadSpeed: 0, progress: 1, file, files: [file] };
  }
  if (response.statusCode < 200 || response.statusCode >= 300) {
    await response.body.dump();
    throw new Error(`Download server returned HTTP ${response.statusCode}`);
  }

  const contentDisposition = firstHeader(response.headers["content-disposition"]);
  const urlName = decodeURIComponent(path.basename(sourceUrl.pathname));
  chosenName ??= fileNameFromContentDisposition(contentDisposition) ?? sanitizeFileName(urlName, "download.bin");
  const desiredPartialPath = safeResolve(outputDirectory, `${chosenName}.part`);
  if (partialPath !== desiredPartialPath) {
    await rename(partialPath, desiredPartialPath).catch(async (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    partialPath = desiredPartialPath;
  }

  const supportsResume = response.statusCode === 206;
  if (offset > 0 && !supportsResume) {
    offset = 0;
    await truncate(partialPath, 0);
  }

  const responseLength = parseLength(response.headers["content-length"]);
  const totalBytes = parseContentRangeTotal(response.headers["content-range"]) || offset + responseLength;
  if (totalBytes > config.maxDownloadBytes) {
    await response.body.dump();
    throw new Error(`Download is larger than the configured ${config.maxDownloadBytes}-byte limit`);
  }

  const contentType = firstHeader(response.headers["content-type"])?.split(";", 1)[0]?.trim() || mediaTypeFor(chosenName);
  const etag = firstHeader(response.headers.etag);
  const lastModified = firstHeader(response.headers["last-modified"]);
  const provisionalFile: JobFile = {
    index: 0,
    name: chosenName,
    relativePath: chosenName,
    size: totalBytes,
    mediaType: contentType,
  };
  await onProgress({
    name: chosenName,
    contentType,
    ...(etag ? { etag } : {}),
    ...(lastModified ? { lastModified } : {}),
    downloadedBytes: offset,
    totalBytes,
    downloadSpeed: 0,
    progress: totalBytes ? offset / totalBytes : 0,
    files: [provisionalFile],
  });

  let downloadedBytes = offset;
  let lastBytes = offset;
  let lastSample = Date.now();
  let lastReport = 0;
  let speed = 0;
  const meter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      downloadedBytes += chunk.length;
      if (downloadedBytes > config.maxDownloadBytes) {
        callback(new Error(`Download exceeded the configured ${config.maxDownloadBytes}-byte limit`));
        return;
      }
      const now = Date.now();
      if (now - lastSample >= 500) {
        speed = ((downloadedBytes - lastBytes) * 1000) / (now - lastSample);
        lastBytes = downloadedBytes;
        lastSample = now;
      }
      if (now - lastReport >= 500) {
        lastReport = now;
        void onProgress({
          downloadedBytes,
          totalBytes,
          downloadSpeed: speed,
          progress: totalBytes ? Math.min(downloadedBytes / totalBytes, 1) : 0,
        }).catch(() => undefined);
      }
      callback(null, chunk);
    },
  });

  await pipeline(response.body, meter, createWriteStream(partialPath, { flags: offset > 0 ? "a" : "w" }), { signal });
  const finalPath = safeResolve(outputDirectory, chosenName);
  await rename(partialPath, finalPath);
  const finalSize = (await stat(finalPath)).size;
  const file: JobFile = { ...provisionalFile, size: finalSize };
  return {
    name: chosenName,
    contentType,
    ...(etag ? { etag } : {}),
    ...(lastModified ? { lastModified } : {}),
    downloadedBytes: finalSize,
    totalBytes: finalSize,
    downloadSpeed: 0,
    progress: 1,
    file,
    files: [file],
  };
}
