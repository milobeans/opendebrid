import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { DownloadJob, PersistedState } from "./types.js";

const EMPTY_STATE: PersistedState = { version: 1, jobs: [] };

export class JobStore {
  readonly filePath: string;
  private jobs = new Map<string, DownloadJob>();
  private writeChain: Promise<void> = Promise.resolve();

  constructor(stateDir: string) {
    this.filePath = path.join(stateDir, "jobs.json");
  }

  async init(): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    try {
      const parsed = JSON.parse(await readFile(this.filePath, "utf8")) as PersistedState;
      if (parsed.version !== 1 || !Array.isArray(parsed.jobs)) throw new Error("Unsupported state file format");
      this.jobs = new Map(parsed.jobs.map((job) => [job.id, structuredClone(job)]));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await this.persist();
    }
  }

  list(): DownloadJob[] {
    return [...this.jobs.values()]
      .map((job) => structuredClone(job))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  get(id: string): DownloadJob | undefined {
    const job = this.jobs.get(id);
    return job ? structuredClone(job) : undefined;
  }

  findBySource(kind: DownloadJob["kind"], source: string): DownloadJob | undefined {
    const job = [...this.jobs.values()].find(
      (candidate) => candidate.kind === kind && candidate.source === source && candidate.status !== "cancelled",
    );
    return job ? structuredClone(job) : undefined;
  }

  async put(job: DownloadJob): Promise<DownloadJob> {
    this.jobs.set(job.id, structuredClone(job));
    await this.persist();
    return structuredClone(job);
  }

  async update(id: string, changes: Partial<DownloadJob>): Promise<DownloadJob> {
    const current = this.jobs.get(id);
    if (!current) throw new Error(`Unknown job: ${id}`);
    const updated = { ...current, ...structuredClone(changes), id: current.id };
    this.jobs.set(id, updated);
    await this.persist();
    return structuredClone(updated);
  }

  async remove(id: string): Promise<DownloadJob | undefined> {
    const current = this.jobs.get(id);
    if (!current) return undefined;
    this.jobs.delete(id);
    await this.persist();
    return structuredClone(current);
  }

  async flush(): Promise<void> {
    await this.writeChain;
  }

  private async persist(): Promise<void> {
    const snapshot: PersistedState = { version: 1, jobs: this.list() };
    const temporaryPath = `${this.filePath}.${process.pid}.tmp`;
    this.writeChain = this.writeChain.then(async () => {
      await writeFile(temporaryPath, `${JSON.stringify(snapshot, null, 2)}\n`, { mode: 0o600 });
      await rename(temporaryPath, this.filePath);
    });
    await this.writeChain;
  }
}
