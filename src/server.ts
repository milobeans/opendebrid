import { timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { access } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import multipart from "@fastify/multipart";
import fastifyStatic from "@fastify/static";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import type { AppConfig } from "./config.js";
import { publicConfig } from "./config.js";
import { JobManager } from "./job-manager.js";
import { parseByteRange } from "./media.js";
import { assertSafeRemoteUrl, safeResolve, UnsafeUrlError } from "./security.js";
import type { DownloadJob } from "./types.js";

const moduleDirectory = path.dirname(fileURLToPath(import.meta.url));
const publicDirectory = path.resolve(moduleDirectory, "../public");

type PublicJob = Omit<DownloadJob, "source" | "outputDirectory" | "metaPath" | "etag" | "lastModified">;

function serializeJob(job: DownloadJob): PublicJob {
  const {
    source: _source,
    outputDirectory: _outputDirectory,
    metaPath: _metaPath,
    etag: _etag,
    lastModified: _lastModified,
    ...publicJob
  } = job;
  return publicJob;
}

function secureTokenEquals(expected: string, actual: string): boolean {
  const expectedBuffer = Buffer.from(expected);
  const actualBuffer = Buffer.from(actual);
  return expectedBuffer.length === actualBuffer.length && timingSafeEqual(expectedBuffer, actualBuffer);
}

function tokenFrom(request: FastifyRequest): string {
  const authorization = request.headers.authorization ?? "";
  if (authorization.startsWith("Bearer ")) return authorization.slice(7);
  const cookie = request.headers.cookie ?? "";
  const session = cookie.split(";").map((item) => item.trim()).find((item) => item.startsWith("hc_session="));
  return session ? decodeURIComponent(session.slice("hc_session=".length)) : "";
}

export async function buildServer(config: AppConfig, existingManager?: JobManager): Promise<FastifyInstance> {
  const server = Fastify({
    logger: {
      level: process.env.HC_LOG_LEVEL || "info",
      redact: ["req.headers.authorization", "req.headers.cookie", "req.body.url", "req.body.magnet", "req.body.token"],
    },
    bodyLimit: 11 * 1024 ** 2,
    requestTimeout: 30_000,
  });
  const manager = existingManager ?? new JobManager(config);
  if (!existingManager) await manager.init();

  await server.register(multipart, {
    limits: { files: 1, fileSize: 10 * 1024 ** 2, fields: 4 },
  });
  await server.register(fastifyStatic, {
    root: publicDirectory,
    prefix: "/",
    index: "index.html",
    cacheControl: true,
    maxAge: "1h",
  });

  server.addHook("onRequest", async (request, reply) => {
    if (!config.apiToken || request.url === "/api/config" || request.url === "/api/health" || request.url === "/api/auth/session" || !request.url.startsWith("/api/") && !request.url.startsWith("/stream/")) {
      return;
    }
    if (!secureTokenEquals(config.apiToken, tokenFrom(request))) {
      await reply.code(401).send({ error: "A valid OpenDebrid API token is required" });
    }
  });

  server.get("/api/health", async () => ({ status: "ok", service: "opendebrid", version: "0.1.0" }));
  server.get("/api/config", async () => publicConfig(config));
  server.post<{ Body: { token?: string } }>("/api/auth/session", async (request, reply) => {
    if (!config.apiToken || !secureTokenEquals(config.apiToken, request.body?.token ?? "")) {
      return await reply.code(401).send({ error: "The API token is not valid" });
    }
    reply.header(
      "Set-Cookie",
      `hc_session=${encodeURIComponent(config.apiToken)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=86400`,
    );
    return { authenticated: true };
  });
  server.get("/api/jobs", async () => ({ jobs: manager.list().map(serializeJob) }));
  server.get<{ Params: { id: string } }>("/api/jobs/:id", async (request, reply) => {
    const job = manager.get(request.params.id);
    if (!job) return await reply.code(404).send({ error: "Job not found" });
    return { job: serializeJob(job) };
  });

  server.post<{ Body: { url?: string } }>("/api/jobs/http", {
    schema: {
      body: {
        type: "object",
        additionalProperties: false,
        required: ["url"],
        properties: { url: { type: "string", minLength: 8, maxLength: 8192 } },
      },
    },
  }, async (request, reply) => {
    const url = request.body.url ?? "";
    await assertSafeRemoteUrl(url, config.allowPrivateNetworks);
    const result = await manager.addHttp(url);
    return await reply.code(result.cached ? 200 : 202).send({ job: serializeJob(result.job), cached: result.cached });
  });

  server.post<{ Body: { magnet?: string } }>("/api/jobs/magnet", {
    schema: {
      body: {
        type: "object",
        additionalProperties: false,
        required: ["magnet"],
        properties: { magnet: { type: "string", minLength: 20, maxLength: 32_768 } },
      },
    },
  }, async (request, reply) => {
    const result = await manager.addMagnet(request.body.magnet ?? "");
    return await reply.code(result.cached ? 200 : 202).send({ job: serializeJob(result.job), cached: result.cached });
  });

  server.post("/api/jobs/torrent", async (request, reply) => {
    const upload = await request.file();
    if (!upload) return await reply.code(400).send({ error: "Attach one .torrent file" });
    if (!upload.filename.toLowerCase().endsWith(".torrent")) {
      upload.file.resume();
      return await reply.code(400).send({ error: "Only .torrent files are accepted" });
    }
    const result = await manager.addTorrentFile(await upload.toBuffer(), upload.filename);
    return await reply.code(result.cached ? 200 : 202).send({ job: serializeJob(result.job), cached: result.cached });
  });

  for (const action of ["pause", "resume", "cancel"] as const) {
    server.post<{ Params: { id: string } }>(`/api/jobs/:id/${action}`, async (request, reply) => {
      if (!manager.get(request.params.id)) return await reply.code(404).send({ error: "Job not found" });
      const job = await manager[action](request.params.id);
      return { job: serializeJob(job) };
    });
  }

  server.delete<{ Params: { id: string }; Querystring: { deleteFiles?: string } }>("/api/jobs/:id", async (request, reply) => {
    const removed = await manager.remove(request.params.id, request.query.deleteFiles !== "false");
    if (!removed) return await reply.code(404).send({ error: "Job not found" });
    return await reply.code(204).send();
  });

  server.get("/api/events", async (request, reply) => {
    reply.hijack();
    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    reply.raw.write(`event: snapshot\ndata: ${JSON.stringify({ jobs: manager.list().map(serializeJob) })}\n\n`);
    const listener = (event: { type: "removed"; id: string } | { type: "job"; job: DownloadJob }): void => {
      const payload = event.type === "job" ? { ...event, job: serializeJob(event.job) } : event;
      reply.raw.write(`event: change\ndata: ${JSON.stringify(payload)}\n\n`);
    };
    const heartbeat = setInterval(() => reply.raw.write(": heartbeat\n\n"), 20_000);
    manager.on("change", listener);
    request.raw.once("close", () => {
      clearInterval(heartbeat);
      manager.off("change", listener);
      reply.raw.end();
    });
  });

  server.get<{ Params: { id: string; index: string } }>("/stream/:id/:index", async (request, reply) => {
    const job = manager.get(request.params.id);
    const fileIndex = Number.parseInt(request.params.index, 10);
    const file = job?.files.find((candidate) => candidate.index === fileIndex);
    if (!job || !file || !Number.isSafeInteger(fileIndex)) return await reply.code(404).send({ error: "File not found" });
    if (job.status !== "completed") {
      return await reply.code(409).send({ error: "This file is not ready to stream" });
    }
    if (file.size === 0) {
      reply.header("Content-Type", file.mediaType);
      reply.header("Content-Length", "0");
      return reply.send(Buffer.alloc(0));
    }

    let range;
    try {
      range = parseByteRange(request.headers.range, file.size) ?? { start: 0, end: file.size - 1 };
    } catch {
      reply.header("Content-Range", `bytes */${file.size}`);
      return await reply.code(416).send({ error: "Requested byte range is not available" });
    }
    const length = range.end - range.start + 1;
    reply.header("Accept-Ranges", "bytes");
    reply.header("Content-Type", file.mediaType);
    reply.header("Content-Length", String(length));
    reply.header("Content-Disposition", `inline; filename*=UTF-8''${encodeURIComponent(file.name)}`);
    if (request.headers.range) {
      reply.code(206);
      reply.header("Content-Range", `bytes ${range.start}-${range.end}/${file.size}`);
    }

    const outputDirectory = safeResolve(config.downloadDir, job.outputDirectory);
    const filePath = safeResolve(outputDirectory, file.relativePath);
    try {
      await access(filePath);
    } catch {
      return await reply.code(404).send({ error: "Downloaded file is missing" });
    }
    return reply.send(createReadStream(filePath, { start: range.start, end: range.end }));
  });

  server.setErrorHandler(async (caught, _request, reply) => {
    const error = caught instanceof Error ? caught : new Error("Unknown server error");
    const status = error instanceof UnsafeUrlError
      ? 400
      : "validation" in error
        ? 400
        : error.name === "RequestFileTooLargeError"
          ? 413
          : error.message.startsWith("Unknown job")
            ? 404
            : 500;
    const message = status >= 500 ? "The request could not be completed" : error.message;
    if (status >= 500) server.log.error(caught);
    else server.log.warn({ err: error, status }, "request rejected");
    await reply.code(status).send({ error: message });
  });

  server.addHook("onClose", async () => {
    await manager.shutdown();
  });
  return server;
}
