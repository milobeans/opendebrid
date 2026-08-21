import dns from "node:dns/promises";
import path from "node:path";
import ipaddr from "ipaddr.js";

const ALLOWED_PROTOCOLS = new Set(["http:", "https:"]);
const SAFE_IP_RANGES = new Set(["unicast"]);

export class UnsafeUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafeUrlError";
  }
}

export function parseRemoteUrl(input: string): URL {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new UnsafeUrlError("Enter a valid HTTP or HTTPS URL");
  }
  if (!ALLOWED_PROTOCOLS.has(url.protocol)) {
    throw new UnsafeUrlError("Only HTTP and HTTPS URLs are supported");
  }
  if (url.username || url.password) {
    throw new UnsafeUrlError("URLs containing embedded credentials are not accepted");
  }
  if (!url.hostname) {
    throw new UnsafeUrlError("The URL must include a hostname");
  }
  return url;
}

export function isPublicIp(address: string): boolean {
  try {
    const parsed = ipaddr.process(address);
    return SAFE_IP_RANGES.has(parsed.range());
  } catch {
    return false;
  }
}

export async function assertSafeRemoteUrl(input: string | URL, allowPrivateNetworks: boolean): Promise<URL> {
  const url = typeof input === "string" ? parseRemoteUrl(input) : input;
  if (allowPrivateNetworks) return url;

  const records = await dns.lookup(url.hostname, { all: true, verbatim: true });
  if (records.length === 0) {
    throw new UnsafeUrlError("The URL hostname did not resolve to an address");
  }
  const unsafe = records.find((record) => !isPublicIp(record.address));
  if (unsafe) {
    throw new UnsafeUrlError(`Private or special-use network address blocked: ${unsafe.address}`);
  }
  return url;
}

export function sanitizeFileName(input: string, fallback = "download.bin"): string {
  const normalized = input.normalize("NFKC").replace(/[\u0000-\u001f\u007f]/g, "");
  const base = path.basename(normalized).replace(/[\\/:*?"<>|]/g, "-").replace(/^\.+/, "").trim();
  const limited = base.slice(0, 180).replace(/[. ]+$/, "");
  return limited || fallback;
}

export function safeResolve(root: string, relativePath: string): string {
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(resolvedRoot, relativePath);
  if (resolved !== resolvedRoot && !resolved.startsWith(`${resolvedRoot}${path.sep}`)) {
    throw new Error("Path escapes the configured download directory");
  }
  return resolved;
}

export function fileNameFromContentDisposition(header: string | undefined): string | undefined {
  if (!header) return undefined;
  const encoded = header.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
  if (encoded) {
    try {
      return sanitizeFileName(decodeURIComponent(encoded));
    } catch {
      // Fall through to the basic filename form.
    }
  }
  const basic = header.match(/filename\s*=\s*(?:"([^"]+)"|([^;]+))/i);
  const candidate = basic?.[1] ?? basic?.[2];
  return candidate ? sanitizeFileName(candidate.trim()) : undefined;
}

export function redactUrl(input: string): string {
  const url = parseRemoteUrl(input);
  url.search = "";
  url.hash = "";
  return url.toString();
}
