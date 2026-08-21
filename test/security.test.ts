import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assertSafeRemoteUrl,
  fileNameFromContentDisposition,
  isPublicIp,
  parseRemoteUrl,
  safeResolve,
  sanitizeFileName,
} from "../src/security.js";

test("remote URL parser accepts only credential-free HTTP(S) URLs", () => {
  assert.equal(parseRemoteUrl("https://example.com/file").hostname, "example.com");
  assert.throws(() => parseRemoteUrl("ftp://example.com/file"), /Only HTTP and HTTPS/);
  assert.throws(() => parseRemoteUrl("https://user:secret@example.com/file"), /credentials/);
});

test("private and special-use IP ranges are not public", () => {
  for (const address of ["127.0.0.1", "10.0.0.2", "169.254.1.1", "192.168.0.1", "::1", "fc00::1", "fe80::1"]) {
    assert.equal(isPublicIp(address), false, address);
  }
  assert.equal(isPublicIp("1.1.1.1"), true);
  assert.equal(isPublicIp("2606:4700:4700::1111"), true);
});

test("safe URL validation blocks local addresses unless explicitly enabled", async () => {
  await assert.rejects(assertSafeRemoteUrl("http://127.0.0.1/file", false), /blocked/);
  assert.equal((await assertSafeRemoteUrl("http://127.0.0.1/file", true)).hostname, "127.0.0.1");
});

test("download names and paths cannot escape their destination", () => {
  assert.equal(sanitizeFileName("../../movie?.mp4"), "movie-.mp4");
  assert.equal(fileNameFromContentDisposition("attachment; filename*=UTF-8''hello%20world.mp4"), "hello world.mp4");
  assert.equal(safeResolve("/tmp/downloads", "job/file.mp4"), "/tmp/downloads/job/file.mp4");
  assert.throws(() => safeResolve("/tmp/downloads", "../private"), /escapes/);
});
