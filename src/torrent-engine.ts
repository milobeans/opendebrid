import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import type { AppConfig } from "./config.js";
import { mediaTypeFor } from "./media.js";
import { safeResolve, sanitizeFileName } from "./security.js";
import type { DownloadJob, JobFile } from "./types.js";

export interface TorrentProgress {
  name?: string;
  downloadedBytes: number;
  totalBytes: number;
  downloadSpeed: number;
  uploadSpeed: number;
  progress: number;
  files?: JobFile[];
}

interface AriaFile {
  index: string;
  path: string;
  length: string;
}

interface AriaStatus {
  gid: string;
  status: "active" | "waiting" | "paused" | "error" | "complete" | "removed";
  totalLength: string;
  completedLength: string;
  downloadSpeed: string;
  uploadSpeed: string;
  errorCode?: string;
  errorMessage?: string;
  followedBy?: string[];
  bittorrent?: { info?: { name?: string } };
  files?: AriaFile[];
}

interface RpcResponse<T> {
  result?: T;
  error?: { code: number; message: string };
}

type ProgressCallback = (progress: TorrentProgress) => Promise<void>;

function delay(milliseconds: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, milliseconds);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(signal.reason instanceof Error ? signal.reason : new Error("Torrent download stopped"));
    }, { once: true });
  });
}

async function reservePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  if (!port) throw new Error("Could not reserve a local port for aria2");
  return port;
}

export class TorrentEngine {
  private process: ChildProcess | undefined;
  private rpcPort = 0;
  private readonly rpcSecret = randomBytes(24).toString("hex");
  private requestId = 0;
  private stderr = "";

  constructor(private readonly config: AppConfig) {}

  async init(): Promise<void> {
    if (this.process) return;
    this.rpcPort = await reservePort();
    const child = spawn(this.config.aria2Path, [
      "--enable-rpc=true",
      "--rpc-listen-all=false",
      `--rpc-listen-port=${this.rpcPort}`,
      `--rpc-secret=${this.rpcSecret}`,
      "--rpc-max-request-size=16M",
      `--dir=${this.config.downloadDir}`,
      "--continue=true",
      "--auto-file-renaming=false",
      "--allow-overwrite=true",
      "--seed-time=0",
      "--summary-interval=0",
      "--console-log-level=warn",
      "--file-allocation=none",
    ], { stdio: ["ignore", "pipe", "pipe"] });
    this.process = child;
    child.stdout?.resume();
    child.stderr?.on("data", (chunk: Buffer) => {
      this.stderr = `${this.stderr}${chunk.toString("utf8")}`.slice(-4000);
    });

    let spawnError: Error | undefined;
    child.once("error", (error) => { spawnError = error; });
    for (let attempt = 0; attempt < 50; attempt += 1) {
      if (spawnError) throw new Error(`Could not start aria2c: ${spawnError.message}`);
      if (child.exitCode !== null) throw new Error(`aria2c exited during startup: ${this.stderr.trim() || `code ${child.exitCode}`}`);
      try {
        await this.rpc<{ version: string }>("aria2.getVersion", []);
        return;
      } catch {
        await delay(100);
      }
    }
    child.kill("SIGTERM");
    throw new Error("aria2c did not open its local RPC endpoint within 5 seconds");
  }

  async download(
    job: DownloadJob,
    signal: AbortSignal,
    onProgress: ProgressCallback,
  ): Promise<TorrentProgress> {
    await this.init();
    const outputDirectory = safeResolve(this.config.downloadDir, job.outputDirectory);
    const options = {
      dir: outputDirectory,
      continue: "true",
      "seed-time": "0",
      "auto-file-renaming": "false",
      "allow-overwrite": "true",
    };
    let gid = job.metaPath
      ? await this.rpc<string>("aria2.addTorrent", [(await readFile(job.metaPath)).toString("base64"), [], options])
      : await this.rpc<string>("aria2.addUri", [[job.source], options]);

    const abort = (): void => {
      void this.rpc("aria2.forceRemove", [gid]).catch(() => undefined);
    };
    signal.addEventListener("abort", abort, { once: true });
    try {
      while (true) {
        if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("Torrent download stopped");
        const status = await this.rpc<AriaStatus>("aria2.tellStatus", [gid, [
          "gid", "status", "totalLength", "completedLength", "downloadSpeed", "uploadSpeed",
          "errorCode", "errorMessage", "followedBy", "bittorrent", "files",
        ]]);
        if (status.status === "complete" && status.followedBy?.[0]) {
          gid = status.followedBy[0];
          await delay(100, signal);
          continue;
        }
        if (status.status === "error") {
          throw new Error(status.errorMessage || `aria2 torrent error ${status.errorCode || "unknown"}`);
        }
        if (status.status === "removed") throw new Error("Torrent was removed from aria2");

        const progress = this.describe(outputDirectory, status);
        if (progress.totalBytes > this.config.maxDownloadBytes) {
          await this.rpc("aria2.forceRemove", [gid]).catch(() => undefined);
          throw new Error(`Torrent is larger than the configured ${this.config.maxDownloadBytes}-byte limit`);
        }
        await onProgress(progress);
        if (status.status === "complete") return { ...progress, progress: 1, downloadSpeed: 0, uploadSpeed: 0 };
        await delay(650, signal);
      }
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }

  async shutdown(): Promise<void> {
    const child = this.process;
    if (!child || child.exitCode !== null) {
      this.process = undefined;
      return;
    }
    await this.rpc("aria2.shutdown", []).catch(() => undefined);
    await Promise.race([
      new Promise<void>((resolve) => child.once("exit", () => resolve())),
      delay(1500).then(() => { child.kill("SIGTERM"); }),
    ]);
    this.process = undefined;
  }

  private describe(outputDirectory: string, status: AriaStatus): TorrentProgress {
    const totalBytes = Number.parseInt(status.totalLength || "0", 10) || 0;
    const downloadedBytes = Number.parseInt(status.completedLength || "0", 10) || 0;
    const files = (status.files ?? []).flatMap((file, position) => {
      if (!file.path || file.path.endsWith("[METADATA]")) return [];
      const absolute = path.resolve(file.path);
      const relativePath = path.relative(outputDirectory, absolute);
      safeResolve(outputDirectory, relativePath);
      const item: JobFile = {
        index: Number.parseInt(file.index, 10) - 1 || position,
        name: sanitizeFileName(path.basename(file.path), `file-${position}`),
        relativePath,
        size: Number.parseInt(file.length, 10) || 0,
        mediaType: mediaTypeFor(file.path),
      };
      return [item];
    });
    return {
      ...(status.bittorrent?.info?.name ? { name: sanitizeFileName(status.bittorrent.info.name, "torrent") } : {}),
      downloadedBytes,
      totalBytes,
      downloadSpeed: Number.parseInt(status.downloadSpeed || "0", 10) || 0,
      uploadSpeed: Number.parseInt(status.uploadSpeed || "0", 10) || 0,
      progress: totalBytes ? Math.min(downloadedBytes / totalBytes, 1) : 0,
      ...(files.length ? { files } : {}),
    };
  }

  private async rpc<T = unknown>(method: string, params: unknown[]): Promise<T> {
    const response = await fetch(`http://127.0.0.1:${this.rpcPort}/jsonrpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: ++this.requestId,
        method,
        params: [`token:${this.rpcSecret}`, ...params],
      }),
      signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) throw new Error(`aria2 RPC returned HTTP ${response.status}`);
    const payload = await response.json() as RpcResponse<T>;
    if (payload.error) throw new Error(`aria2 RPC ${payload.error.code}: ${payload.error.message}`);
    return payload.result as T;
  }
}
