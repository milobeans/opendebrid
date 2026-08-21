import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { JobStore } from "../src/store.js";
import type { DownloadJob } from "../src/types.js";

function exampleJob(id = "example"): DownloadJob {
  const timestamp = "2026-08-21T00:00:00.000Z";
  return {
    id,
    kind: "http",
    name: "Example",
    source: "https://example.com/file.bin",
    sourceDisplay: "https://example.com/file.bin",
    status: "queued",
    createdAt: timestamp,
    updatedAt: timestamp,
    progress: 0,
    downloadedBytes: 0,
    totalBytes: 10,
    downloadSpeed: 0,
    uploadSpeed: 0,
    outputDirectory: id,
    files: [],
  };
}

test("job state persists atomically and is returned as defensive copies", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "opendebrid-store-"));
  try {
    const store = new JobStore(directory);
    await store.init();
    const input = exampleJob();
    await store.put(input);
    input.name = "Mutated elsewhere";
    assert.equal(store.get("example")?.name, "Example");
    await store.update("example", { status: "completed", progress: 1 });

    const reopened = new JobStore(directory);
    await reopened.init();
    assert.equal(reopened.get("example")?.status, "completed");
    const raw = JSON.parse(await readFile(path.join(directory, "jobs.json"), "utf8"));
    assert.equal(raw.version, 1);
    assert.equal(raw.jobs.length, 1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
