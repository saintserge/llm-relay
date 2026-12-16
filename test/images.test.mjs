import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  detectImageMime,
  encodeImageFileToDataUrl,
  readTextAttachment
} from "../src/images.mjs";

// Minimal valid 1x1 PNG bytes.
const TINY_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000000020001e221bc330000000049454e44ae426082",
  "hex"
);

test("detectImageMime identifies PNG, JPEG, GIF, and WebP from magic bytes", () => {
  assert.equal(detectImageMime(TINY_PNG), "image/png");
  assert.equal(
    detectImageMime(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(16)])),
    "image/jpeg"
  );
  assert.equal(
    detectImageMime(Buffer.concat([Buffer.from("GIF89a", "ascii"), Buffer.alloc(16)])),
    "image/gif"
  );
  assert.equal(
    detectImageMime(Buffer.from("RIFF0000WEBPextra", "ascii")),
    "image/webp"
  );
  assert.equal(detectImageMime(Buffer.from("not an image at all")), null);
});

test("encodeImageFileToDataUrl validates format, size, and allowedRoots", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-img-test-"));
  const otherDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-img-other-"));
  try {
    const pngPath = path.join(dir, "sample.png");
    fs.writeFileSync(pngPath, TINY_PNG);

    const encoded = encodeImageFileToDataUrl(pngPath, { allowedRoots: [dir] });
    assert.equal(encoded.mime, "image/png");
    assert.equal(encoded.bytes, TINY_PNG.length);
    assert.equal(encoded.dataUrl, `data:image/png;base64,${TINY_PNG.toString("base64")}`);

    assert.throws(
      () => encodeImageFileToDataUrl(pngPath, { allowedRoots: [otherDir] }),
      /outside allowed roots/
    );

    assert.throws(
      () => encodeImageFileToDataUrl(pngPath, { maxBytes: 10 }),
      /exceeding limit/
    );

    const fakePng = path.join(dir, "fake.png");
    fs.writeFileSync(fakePng, "plain text pretending to be png");
    assert.throws(
      () => encodeImageFileToDataUrl(fakePng),
      /Unsupported or unrecognized image format/
    );

    const txtPath = path.join(dir, "code.js");
    fs.writeFileSync(txtPath, "export const x = 42;\n");
    const attachment = readTextAttachment(txtPath, { allowedRoots: [dir] });
    assert.equal(attachment.content, "export const x = 42;\n");

    assert.throws(
      () => readTextAttachment(pngPath, { allowedRoots: [dir] }),
      /appears to be binary/
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(otherDir, { recursive: true, force: true });
  }
});

test("assertWithinAllowedRoots expands ~/ paths for both target and allowedRoots", () => {
  const home = fs.realpathSync(os.homedir());
  const testFile = fs.realpathSync(new URL("../package.json", import.meta.url));
  const testDir = path.dirname(testFile);
  if (testFile.startsWith(home + path.sep)) {
    const tildeFile = `~/${path.relative(home, testFile)}`;
    const tildeDir = `~/${path.relative(home, testDir)}`;
    const attachment = readTextAttachment(tildeFile, { allowedRoots: [tildeDir] });
    assert.match(attachment.content, /"name": "llm-relay"/);
  }
});
