import fs from "node:fs";
import path from "node:path";

import { expandHome } from "./config.mjs";

export const DEFAULT_MAX_IMAGE_BYTES = 20 * 1024 * 1024;
export const DEFAULT_MAX_TEXT_FILE_BYTES = 2 * 1024 * 1024;

export function detectImageMime(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return "image/png";
  }

  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return "image/jpeg";
  }

  // GIF87a / GIF89a
  const gifHeader = buffer.subarray(0, 6).toString("ascii");
  if (gifHeader === "GIF87a" || gifHeader === "GIF89a") {
    return "image/gif";
  }

  // WebP: RIFF....WEBP
  if (
    buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
    buffer.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }

  return null;
}

export function assertWithinAllowedRoots(filePath, allowedRoots) {
  const realTarget = fs.realpathSync(expandHome(filePath));
  if (!Array.isArray(allowedRoots) || allowedRoots.length === 0) {
    return realTarget;
  }

  for (const root of allowedRoots) {
    if (!root) continue;
    let realRoot;
    try {
      realRoot = fs.realpathSync(expandHome(root));
    } catch {
      continue;
    }
    if (realTarget === realRoot || realTarget.startsWith(realRoot + path.sep)) {
      return realTarget;
    }
  }

  throw new Error(`Path "${filePath}" is outside allowed roots`);
}

export function encodeImageFileToDataUrl(filePath, options = {}) {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_IMAGE_BYTES;
  const resolved = assertWithinAllowedRoots(filePath, options.allowedRoots);
  const stat = fs.statSync(resolved);
  if (!stat.isFile()) {
    throw new Error(`Image path is not a regular file: ${filePath}`);
  }
  if (stat.size === 0) {
    throw new Error(`Image file is empty: ${filePath}`);
  }
  if (stat.size > maxBytes) {
    throw new Error(
      `Image file "${filePath}" is ${stat.size} bytes, exceeding limit of ${maxBytes} bytes`
    );
  }

  const buffer = fs.readFileSync(resolved);
  const mime = detectImageMime(buffer);
  if (!mime) {
    throw new Error(
      `Unsupported or unrecognized image format for "${filePath}" (supported: PNG, JPEG, GIF, WebP)`
    );
  }

  return {
    path: resolved,
    mime,
    bytes: buffer.length,
    dataUrl: `data:${mime};base64,${buffer.toString("base64")}`
  };
}

export function readTextAttachment(filePath, options = {}) {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_TEXT_FILE_BYTES;
  const resolved = assertWithinAllowedRoots(filePath, options.allowedRoots);
  const stat = fs.statSync(resolved);
  if (!stat.isFile()) {
    throw new Error(`Attachment path is not a regular file: ${filePath}`);
  }
  if (stat.size > maxBytes) {
    throw new Error(
      `Attachment "${filePath}" is ${stat.size} bytes, exceeding limit of ${maxBytes} bytes`
    );
  }

  const buffer = fs.readFileSync(resolved);
  if (buffer.includes(0)) {
    throw new Error(`Attachment "${filePath}" appears to be binary; use image input for images`);
  }

  return {
    path: resolved,
    bytes: buffer.length,
    content: buffer.toString("utf8")
  };
}
