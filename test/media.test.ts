import assert from "node:assert/strict";
import { test } from "node:test";
import { isPlayableMedia, mediaTypeFor, parseByteRange } from "../src/media.js";

test("media types are detected without trusting user headers", () => {
  assert.equal(mediaTypeFor("movie.MP4"), "video/mp4");
  assert.equal(mediaTypeFor("archive.unknown"), "application/octet-stream");
  assert.equal(isPlayableMedia("audio/flac"), true);
  assert.equal(isPlayableMedia("application/pdf"), false);
});

test("standard, open-ended, and suffix byte ranges are parsed", () => {
  assert.deepEqual(parseByteRange("bytes=10-19", 100), { start: 10, end: 19 });
  assert.deepEqual(parseByteRange("bytes=90-", 100), { start: 90, end: 99 });
  assert.deepEqual(parseByteRange("bytes=-10", 100), { start: 90, end: 99 });
  assert.throws(() => parseByteRange("bytes=100-120", 100), RangeError);
  assert.throws(() => parseByteRange("items=0-1", 100), RangeError);
});
