import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { expandHome } from "./config.mjs";

export const DEFAULT_INSTRUCTION_FILENAMES = [
  "AGENTS.md",
  "CLAUDE.md",
  "GEMINI.md",
  path.join(".claude", "CLAUDE.md")
];

export const DEFAULT_WORKSPACE_ALLOWED_ROOTS = [
  path.join(os.homedir(), "Projects"),
  path.join(os.homedir(), "code"),
  path.join(os.homedir(), "workspace")
];

export const DEFAULT_MAX_WORKSPACE_DOCS_CHARS = 64000;

function safeRealpath(targetPath) {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return null;
  }
}

function isWithinRoot(realTarget, realRoot) {
  return realTarget === realRoot || realTarget.startsWith(realRoot + path.sep);
}

export function resolveAllowedWorkspace(workspacePath, allowedRoots = []) {
  if (typeof workspacePath !== "string" || !workspacePath.trim()) {
    return null;
  }
  const expanded = expandHome(workspacePath.trim());
  const realTarget = safeRealpath(expanded);
  if (!realTarget) {
    throw Object.assign(new Error(`Workspace path does not exist: ${workspacePath}`), {
      statusCode: 400,
      code: "invalid_workspace"
    });
  }

  const stat = fs.statSync(realTarget);
  const realDir = stat.isDirectory() ? realTarget : path.dirname(realTarget);

  if (Array.isArray(allowedRoots) && allowedRoots.length > 0) {
    let matchedRoot = null;
    for (const root of allowedRoots) {
      const realRoot = safeRealpath(expandHome(root));
      if (realRoot && isWithinRoot(realDir, realRoot)) {
        // Prefer the deepest matching root so ancestor traversal stays inside it.
        if (!matchedRoot || realRoot.length > matchedRoot.length) {
          matchedRoot = realRoot;
        }
      }
    }
    if (!matchedRoot) {
      throw Object.assign(
        new Error(`Workspace path "${workspacePath}" is outside workspaceContext.allowedRoots`),
        { statusCode: 403, code: "workspace_not_allowed" }
      );
    }
    return { workspaceDir: realDir, boundaryRoot: matchedRoot };
  }

  return { workspaceDir: realDir, boundaryRoot: path.parse(realDir).root };
}

function findWalkChain(startDir, boundaryRoot) {
  const dirs = [];
  let current = startDir;
  const homeDir = safeRealpath(os.homedir());

  while (true) {
    dirs.push(current);

    // Stop at git root (works for linked worktrees where .git is a file).
    if (fs.existsSync(path.join(current, ".git"))) {
      break;
    }

    if (current === boundaryRoot) {
      break;
    }

    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    // Never walk above user's home dir unless boundaryRoot explicitly allows it.
    if (homeDir && current === homeDir) {
      break;
    }
    if (boundaryRoot && !isWithinRoot(parent, boundaryRoot)) {
      break;
    }
    current = parent;
  }

  // Return root-most first so deeper directory instructions override/supplement root ones.
  return dirs.reverse();
}

export function loadWorkspaceInstructions(workspacePath, options = {}) {
  const allowedRoots = options.allowedRoots ?? [];
  const fileNames =
    Array.isArray(options.fileNames) && options.fileNames.length > 0
      ? options.fileNames
      : DEFAULT_INSTRUCTION_FILENAMES;
  const maxTotalChars =
    Number.isInteger(options.maxTotalChars) && options.maxTotalChars > 0
      ? options.maxTotalChars
      : DEFAULT_MAX_WORKSPACE_DOCS_CHARS;

  const resolved = resolveAllowedWorkspace(workspacePath, allowedRoots);
  if (!resolved) {
    return { workspaceDir: null, files: [], text: "", truncated: false };
  }

  const dirs = findWalkChain(resolved.workspaceDir, resolved.boundaryRoot);
  const seenRealFiles = new Set();
  const discovered = [];

  for (const dir of dirs) {
    for (const relName of fileNames) {
      const candidate = path.join(dir, relName);
      if (!fs.existsSync(candidate)) continue;
      const realFile = safeRealpath(candidate);
      if (!realFile || seenRealFiles.has(realFile)) continue;

      if (Array.isArray(allowedRoots) && allowedRoots.length > 0) {
        if (!isWithinRoot(realFile, resolved.boundaryRoot)) continue;
      }

      let stat;
      try {
        stat = fs.statSync(realFile);
      } catch {
        continue;
      }
      if (!stat.isFile()) continue;

      seenRealFiles.add(realFile);
      const raw = fs.readFileSync(realFile, "utf8").trim();
      if (!raw) continue;

      const label = path.relative(dirs[0], candidate) || path.basename(candidate);
      discovered.push({
        path: realFile,
        label,
        chars: raw.length,
        content: raw
      });
    }
  }

  // Also include explicitly configured extra instruction files, subject to allowedRoots.
  if (Array.isArray(options.extraFiles)) {
    const canonicalRoots = Array.isArray(allowedRoots)
      ? allowedRoots.map((r) => safeRealpath(expandHome(r))).filter(Boolean)
      : [];

    for (const extra of options.extraFiles) {
      const realFile = safeRealpath(expandHome(extra));
      if (!realFile || seenRealFiles.has(realFile)) continue;
      if (Array.isArray(allowedRoots) && allowedRoots.length > 0) {
        if (!canonicalRoots.some((root) => isWithinRoot(realFile, root))) {
          continue;
        }
      }
      try {
        const stat = fs.statSync(realFile);
        if (!stat.isFile()) continue;
        const raw = fs.readFileSync(realFile, "utf8").trim();
        if (!raw) continue;
        seenRealFiles.add(realFile);
        discovered.push({
          path: realFile,
          label: extra,
          chars: raw.length,
          content: raw
        });
      } catch {
        // Ignore missing optional extraFiles.
      }
    }
  }

  if (discovered.length === 0) {
    return {
      workspaceDir: resolved.workspaceDir,
      files: [],
      text: `[Workspace Context]\nActive workspace path: ${resolved.workspaceDir}`,
      staticText: "",
      truncated: false
    };
  }

  // Place shared project instructions BEFORE the per-directory Active workspace path
  // and reserve a path-length-independent footer budget so identical oversized docs
  // across differently named worktrees truncate identically and share prompt_cache_key.
  const headerPrefix = "[Workspace Context]";
  const footer = `\n\nActive workspace path: ${resolved.workspaceDir}`;
  const fixedFooterReserve = Math.min(256, Math.floor(maxTotalChars / 4));
  const docSections = [headerPrefix];
  let remaining = Math.max(0, maxTotalChars - headerPrefix.length - fixedFooterReserve);
  let truncated = false;
  const loadedFiles = [];

  for (const doc of discovered) {
    const header = `\n\n--- Project Instructions (${doc.label}) ---\n`;
    if (remaining <= header.length + 64) {
      truncated = true;
      break;
    }

    let body = doc.content;
    const budget = remaining - header.length;
    if (body.length > budget) {
      body = `${body.slice(0, Math.max(0, budget - 48))}\n[...truncated by llm-relay...]`;
      truncated = true;
    }

    docSections.push(`${header}${body}`);
    remaining -= header.length + body.length;
    loadedFiles.push({ path: doc.path, label: doc.label, chars: body.length });
  }

  const staticText = loadedFiles.length > 0 ? docSections.join("") : "";
  const text =
    loadedFiles.length > 0
      ? `${staticText}${footer}`
      : `[Workspace Context]\nActive workspace path: ${resolved.workspaceDir}`;

  return {
    workspaceDir: resolved.workspaceDir,
    files: loadedFiles,
    text,
    staticText,
    truncated
  };
}
