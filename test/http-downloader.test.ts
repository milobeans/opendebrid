import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { AppConfig } from "../src/config.js";
import { downloadHttp } from "../src/http-downloader.js";
import type { DownloadJob } from "../src/types.js";

const payload = Buffer.from("OpenDebrid resumable download fixture\n".repeat(64));

async function fixtureServer(): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((request, response) => {
    const range = /^bytes=(\d+)-$/.exec(request.headers.range ?? "");
    const start = range?.[1] ? Number.parseInt(range[1], 10) : 0;
    response.statusCode = start ? 206 : 200;
    response.setHeader("content-type", "video/mp4");
    response.setHeader("content-disposition", "attachment; filename=fixture.mp4");
    response.setHeader("etag", '"fixture-v1"');
    response.setHeader("content-length", String(payload.length - start));
    if (start) response.setHeader("content-range", `bytes ${start}-${payload.length - 1}/${payload.length}`);
    response.end(payload.subarray(start));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert(address && typeof address === "object");
  return {
    url: `http://127.0.0.1:${address.port}/original-name.bin`,
    close: async () => await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  };
}

function config(root: string): AppConfig {
  return {
    host: "127.0.0.1",
    port: 8787,
    downloadDir: path.join(root, "downloads"),
    stateDir: path.join(root, "state"),
    aria2Path: "aria2c",
    maxConcurrent: 2,
    allowPrivateNetworks: true,
    maxDownloadBytes: 1024 ** 2,
    authenticationEnabled: false,
  };
}

function job(url: string): DownloadJob {
  const timestamp = new Date().toISOString();
  return {
    id: "fixture-job",
    kind: "http",
    name: "Resolving",
    source: url,
    sourceDisplay: url,
    status: "downloading",
    createdAt: timestamp,
    updatedAt: timestamp,
    progress: 0,
    downloadedBytes: 0,
    totalBytes: 0,
    downloadSpeed: 0,
    uploadSpeed: 0,
    outputDirectory: "fixture-job",
    files: [],
  };
}

test("HTTP downloads honor server filenames and produce streamable files", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "opendebrid-http-"));
  const fixture = await fixtureServer();
  try {
    const result = await downloadHttp(job(fixture.url), config(root), new AbortController().signal, async () => undefined);
    assert.equal(result.file.name, "fixture.mp4");
    assert.equal(result.file.mediaType, "video/mp4");
    assert.deepEqual(await readFile(path.join(root, "downloads", "fixture-job", "fixture.mp4")), payload);
  } finally {
    await fixture.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("HTTP downloads resume an existing partial file with a Range request", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "opendebrid-resume-"));
  const fixture = await fixtureServer();
  try {
    const currentJob = job(fixture.url);
    currentJob.name = "fixture.mp4";
    currentJob.files = [{ index: 0, name: "fixture.mp4", relativePath: "fixture.mp4", size: payload.length, mediaType: "video/mp4" }];
    currentJob.etag = '"fixture-v1"';
    const directory = path.join(root, "downloads", currentJob.outputDirectory);
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, "fixture.mp4.part"), payload.subarray(0, 100));
    const result = await downloadHttp(currentJob, config(root), new AbortController().signal, async () => undefined);
    assert.equal(result.downloadedBytes, payload.length);
    assert.deepEqual(await readFile(path.join(directory, "fixture.mp4")), payload);
  } finally {
    await fixture.close();
    await rm(root, { recursive: true, force: true });
  }
});
