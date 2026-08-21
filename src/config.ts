import path from "node:path";
import type { PublicConfig } from "./types.js";

function integerEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer from ${min} to ${max}`);
  }
  return value;
}

function booleanEnv(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (!raw) return fallback;
  if (raw === "true" || raw === "1") return true;
  if (raw === "false" || raw === "0") return false;
  throw new Error(`${name} must be true or false`);
}

export interface AppConfig extends PublicConfig {
  downloadDir: string;
  stateDir: string;
  aria2Path: string;
  apiToken?: string;
}

export function loadConfig(cwd = process.cwd()): AppConfig {
  const apiToken = process.env.HC_API_TOKEN?.trim();
  const host = process.env.HC_HOST?.trim() || "127.0.0.1";
  if (host !== "127.0.0.1" && host !== "::1" && !apiToken) {
    throw new Error("HC_API_TOKEN is required when HC_HOST is not a loopback address");
  }

  return {
    host,
    port: integerEnv("HC_PORT", 8787, 1, 65_535),
    downloadDir: path.resolve(cwd, process.env.HC_DOWNLOAD_DIR || "downloads"),
    stateDir: path.resolve(cwd, process.env.HC_STATE_DIR || "state"),
    aria2Path: process.env.HC_ARIA2_PATH?.trim() || "aria2c",
    maxConcurrent: integerEnv("HC_MAX_CONCURRENT", 2, 1, 16),
    allowPrivateNetworks: booleanEnv("HC_ALLOW_PRIVATE_NETWORKS", false),
    maxDownloadBytes: integerEnv("HC_MAX_DOWNLOAD_BYTES", 100 * 1024 ** 3, 1, Number.MAX_SAFE_INTEGER),
    authenticationEnabled: Boolean(apiToken),
    ...(apiToken ? { apiToken } : {}),
  };
}

export function publicConfig(config: AppConfig): PublicConfig {
  return {
    host: config.host,
    port: config.port,
    maxConcurrent: config.maxConcurrent,
    allowPrivateNetworks: config.allowPrivateNetworks,
    maxDownloadBytes: config.maxDownloadBytes,
    authenticationEnabled: config.authenticationEnabled,
  };
}
