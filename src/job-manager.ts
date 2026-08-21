import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { AppConfig } from "./config.js";
import { downloadHttp, type DownloadProgress } from "./http-downloader.js";
import { redactUrl, safeResolve } from "./security.js";
import { JobStore } from "./store.js";
import { TorrentEngine, type TorrentProgress } from "./torrent-engine.js";
import type { DownloadJob } from "./types.js";

const ACTIVE_STATUSES = new Set(["resolving", "downloading"]);

function now(): string {
  return new Date().toISOString();
}

function createId(): string {
  return randomUUID().replaceAll("-", "").slice(0, 16);
}

function validateMagnet(input: string): string {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw new Error("Enter a valid magnet link");
  }
  if (url.protocol !== "magnet:") throw new Error("Torrent source must be a magnet link");
  const exactTopic = url.searchParams.get("xt") ?? "";
  if (!/^urn:btih:(?:[a-f0-9]{40}|[a-z2-7]{32})$/i.test(exactTopic)) {
    throw new Error("Magnet link must contain a valid BitTorrent info hash");
  }
  return input.trim();
}

function magnetDisplay(input: string): string {
  const url = new URL(input);
  const topic = url.searchParams.get("xt") ?? "magnet";
  const name = url.searchParams.get("dn");
  return name ? `Magnet: ${name}` : `Magnet: ${topic.slice(-12)}`;
}

export class JobManager extends EventEmitter {
  readonly store: JobStore;
  readonly torrents: TorrentEngine;
  private readonly active = new Map<string, AbortController>();
  private pumping = false;
  private stopping = false;

  constructor(readonly config: AppConfig) {
    super();
    this.store = new JobStore(config.stateDir);
    this.torrents = new TorrentEngine(config);
  }

  async init(): Promise<void> {
    await mkdir(this.config.downloadDir, { recursive: true });
    await mkdir(path.join(this.config.stateDir, "torrents"), { recursive: true });
    await this.torrents.init();
    await this.store.init();
    for (const job of this.store.list()) {
      if (ACTIVE_STATUSES.has(job.status)) {
        await this.store.update(job.id, {
          status: "queued",
          updatedAt: now(),
          downloadSpeed: 0,
          uploadSpeed: 0,
          error: "OpenDebrid restarted; the job was safely re-queued",
        });
      }
    }
    void this.pump();
  }

  list(): DownloadJob[] {
    return this.store.list();
  }

  get(id: string): DownloadJob | undefined {
    return this.store.get(id);
  }

  async addHttp(source: string): Promise<{ job: DownloadJob; cached: boolean }> {
    const normalized = new URL(source.trim()).toString();
    const existing = this.store.findBySource("http", normalized);
    if (existing) return { job: existing, cached: existing.status === "completed" };
    const id = createId();
    const timestamp = now();
    const job: DownloadJob = {
      id,
      kind: "http",
      name: "Resolving download…",
      source: normalized,
      sourceDisplay: redactUrl(normalized),
      status: "queued",
      createdAt: timestamp,
      updatedAt: timestamp,
      progress: 0,
      downloadedBytes: 0,
      totalBytes: 0,
      downloadSpeed: 0,
      uploadSpeed: 0,
      outputDirectory: id,
      files: [],
    };
    await this.store.put(job);
    this.changed(job);
    void this.pump();
    return { job, cached: false };
  }

  async addMagnet(source: string): Promise<{ job: DownloadJob; cached: boolean }> {
    const normalized = validateMagnet(source);
    const existing = this.store.findBySource("torrent", normalized);
    if (existing) return { job: existing, cached: existing.status === "completed" };
    const id = createId();
    const timestamp = now();
    const job: DownloadJob = {
      id,
      kind: "torrent",
      name: "Resolving torrent metadata…",
      source: normalized,
      sourceDisplay: magnetDisplay(normalized),
      status: "queued",
      createdAt: timestamp,
      updatedAt: timestamp,
      progress: 0,
      downloadedBytes: 0,
      totalBytes: 0,
      downloadSpeed: 0,
      uploadSpeed: 0,
      outputDirectory: id,
      files: [],
    };
    await this.store.put(job);
    this.changed(job);
    void this.pump();
    return { job, cached: false };
  }

  async addTorrentFile(data: Buffer, originalName: string): Promise<{ job: DownloadJob; cached: boolean }> {
    if (data.length === 0 || data.length > 10 * 1024 ** 2) throw new Error("Torrent file must be between 1 byte and 10 MiB");
    const digest = createHash("sha256").update(data).digest("hex");
    const source = `torrent-file:${digest}`;
    const existing = this.store.findBySource("torrent", source);
    if (existing) return { job: existing, cached: existing.status === "completed" };

    const id = createId();
    const metaPath = safeResolve(path.join(this.config.stateDir, "torrents"), `${id}.torrent`);
    await writeFile(metaPath, data, { mode: 0o600 });
    const timestamp = now();
    const job: DownloadJob = {
      id,
      kind: "torrent",
      name: originalName.replace(/\.torrent$/i, "") || "Torrent",
      source,
      sourceDisplay: originalName || "Uploaded .torrent file",
      status: "queued",
      createdAt: timestamp,
      updatedAt: timestamp,
      progress: 0,
      downloadedBytes: 0,
      totalBytes: 0,
      downloadSpeed: 0,
      uploadSpeed: 0,
      outputDirectory: id,
      files: [],
      metaPath,
    };
    await this.store.put(job);
    this.changed(job);
    void this.pump();
    return { job, cached: false };
  }

  async pause(id: string): Promise<DownloadJob> {
    const job = this.requireJob(id);
    if (!["queued", "resolving", "downloading"].includes(job.status)) return job;
    const updated = await this.store.update(id, {
      status: "paused",
      updatedAt: now(),
      downloadSpeed: 0,
      uploadSpeed: 0,
      error: undefined,
    });
    this.active.get(id)?.abort(new Error("Paused"));
    this.changed(updated);
    return updated;
  }

  async resume(id: string): Promise<DownloadJob> {
    const job = this.requireJob(id);
    if (!["paused", "failed", "cancelled"].includes(job.status)) return job;
    const updated = await this.store.update(id, {
      status: "queued",
      updatedAt: now(),
      downloadSpeed: 0,
      uploadSpeed: 0,
      error: undefined,
    });
    this.changed(updated);
    void this.pump();
    return updated;
  }

  async cancel(id: string): Promise<DownloadJob> {
    this.requireJob(id);
    const updated = await this.store.update(id, {
      status: "cancelled",
      updatedAt: now(),
      downloadSpeed: 0,
      uploadSpeed: 0,
      error: undefined,
    });
    this.active.get(id)?.abort(new Error("Cancelled"));
    this.changed(updated);
    return updated;
  }

  async remove(id: string, deleteFiles: boolean): Promise<boolean> {
    const job = this.store.get(id);
    if (!job) return false;
    await this.cancel(id);
    const removed = await this.store.remove(id);
    if (!removed) return false;
    if (deleteFiles) {
      const output = safeResolve(this.config.downloadDir, removed.outputDirectory);
      await rm(output, { recursive: true, force: true });
    }
    if (removed.metaPath) {
      const metaPath = safeResolve(path.join(this.config.stateDir, "torrents"), path.basename(removed.metaPath));
      await rm(metaPath, { force: true });
    }
    this.emit("change", { type: "removed", id });
    return true;
  }

  async shutdown(): Promise<void> {
    this.stopping = true;
    for (const controller of this.active.values()) controller.abort(new Error("Server shutting down"));
    await this.store.flush();
    await this.torrents.shutdown();
  }

  private async pump(): Promise<void> {
    if (this.pumping || this.stopping) return;
    this.pumping = true;
    try {
      while (this.active.size < this.config.maxConcurrent) {
        const next = this.store.list().reverse().find((job) => job.status === "queued" && !this.active.has(job.id));
        if (!next) break;
        const controller = new AbortController();
        this.active.set(next.id, controller);
        const resolving = await this.store.update(next.id, { status: "resolving", updatedAt: now(), error: undefined });
        this.changed(resolving);
        void this.run(resolving, controller);
      }
    } finally {
      this.pumping = false;
    }
  }

  private async run(job: DownloadJob, controller: AbortController): Promise<void> {
    try {
      const downloading = await this.store.update(job.id, { status: "downloading", updatedAt: now() });
      this.changed(downloading);
      const onProgress = async (progress: DownloadProgress | TorrentProgress): Promise<void> => {
        const current = this.store.get(job.id);
        if (!current || current.status !== "downloading") return;
        const updated = await this.store.update(job.id, { ...progress, updatedAt: now() });
        this.changed(updated);
      };
      const result = job.kind === "http"
        ? await downloadHttp(downloading, this.config, controller.signal, onProgress)
        : await this.torrents.download(downloading, controller.signal, onProgress);
      const current = this.store.get(job.id);
      if (current?.status === "downloading") {
        const timestamp = now();
        const completed = await this.store.update(job.id, {
          ...result,
          files: "file" in result ? [result.file] : result.files ?? current.files,
          status: "completed",
          progress: 1,
          downloadSpeed: 0,
          uploadSpeed: 0,
          updatedAt: timestamp,
          completedAt: timestamp,
          error: undefined,
        });
        this.changed(completed);
      }
    } catch (error) {
      const current = this.store.get(job.id);
      if (current && ACTIVE_STATUSES.has(current.status)) {
        const failed = await this.store.update(job.id, {
          status: "failed",
          updatedAt: now(),
          downloadSpeed: 0,
          uploadSpeed: 0,
          error: error instanceof Error ? error.message : "Download failed",
        });
        this.changed(failed);
      }
    } finally {
      this.active.delete(job.id);
      void this.pump();
    }
  }

  private requireJob(id: string): DownloadJob {
    const job = this.store.get(id);
    if (!job) throw new Error(`Unknown job: ${id}`);
    return job;
  }

  private changed(job: DownloadJob): void {
    this.emit("change", { type: "job", job });
  }
}
