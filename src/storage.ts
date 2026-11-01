import type { DataAdapter, TFile } from "obsidian";
import type { SaveHistoryPlugin } from "./main";

export type SnapshotRecord = {
  timestamp: string; // ISO
  content: string;
  name: string;
  favorite?: boolean;
};

export function normalizeRecord(raw: Record<string, unknown>): SnapshotRecord {
  return {
    timestamp: String(raw.timestamp ?? ""),
    content: String(raw.content ?? ""),
    name: String(raw.name ?? raw.reason ?? ""),
    favorite: Boolean(raw.favorite),
  };
}

const LEGACY_SNAPSHOT_ROOT = ".versions(SH)";

export function getSnapshotRoot(plugin: SaveHistoryPlugin): string {
  return plugin.settings.snapshotFolder || LEGACY_SNAPSHOT_ROOT;
}

export function getSnapshotDirPath(plugin: SaveHistoryPlugin, vaultRelativePath: string): string {
  const normalized = vaultRelativePath.replace(/^\/+/, "");
  return `${getSnapshotRoot(plugin)}/${normalized}`;
}

export function getSnapshotFilePath(plugin: SaveHistoryPlugin, vaultRelativePath: string, timestamp: string): string {
  const safeTimestamp = timestamp.replace(/:/g, "-");
  return `${getSnapshotDirPath(plugin, vaultRelativePath)}/${safeTimestamp}.json`;
}

export async function ensureSnapshotDir(plugin: SaveHistoryPlugin, vaultRelativePath: string) {
  const dirPath = getSnapshotDirPath(plugin, vaultRelativePath);
  const adapter = plugin.app.vault.adapter;

  const parts = dirPath.split("/");
  let currentPath = "";
  for (const part of parts) {
    if (!part) continue;
    currentPath = currentPath ? `${currentPath}/${part}` : part;
    if (!(await adapter.exists(currentPath))) {
      try {
        await adapter.mkdir(currentPath);
      } catch {
        // Safe fallback in case multiple calls try to create it simultaneously
      }
    }
  }
}

export async function saveSnapshotContent(
  plugin: SaveHistoryPlugin,
  vaultRelativePath: string,
  timestamp: string,
  content: string,
  name: string
) {
  await ensureSnapshotDir(plugin, vaultRelativePath);

  const record: SnapshotRecord = { timestamp, content, name };
  const filePath = getSnapshotFilePath(plugin, vaultRelativePath, timestamp);
  const adapter = plugin.app.vault.adapter;

  await adapter.write(filePath, JSON.stringify(record, null, 2));
}

export async function listSnapshotsForFile(
  plugin: SaveHistoryPlugin,
  vaultRelativePath: string
): Promise<(SnapshotRecord & { filePath: string })[]> {
  const dirPath = getSnapshotDirPath(plugin, vaultRelativePath);
  const adapter = plugin.app.vault.adapter;

  if (!(await adapter.exists(dirPath))) {
    return [];
  }

  let listResult: { files: string[]; folders: string[] } | undefined;
  try {
    listResult = await adapter.list(dirPath);
  } catch {
    return [];
  }

  const jsonFiles = (listResult.files || [])
    .map((p: string) => p.replace(/\\/g, "/"))
    .filter((p: string) => p.endsWith(".json"))
    .sort();

  const snapshots: (SnapshotRecord & { filePath: string })[] = [];
  for (const p of jsonFiles) {
    const fullVaultPath = p.startsWith(dirPath) ? p : `${dirPath}/${p}`;
    try {
      const json = await adapter.read(fullVaultPath);
      if (json) {
        const record = normalizeRecord(JSON.parse(json) as Record<string, unknown>);
        snapshots.push({
          ...record,
          filePath: fullVaultPath
        });
      }
    } catch {
      // ignore
    }
  }

  snapshots.sort((a, b) => (a.timestamp > b.timestamp ? -1 : 1));
  return snapshots;
}

export async function readSnapshotContent(
  plugin: SaveHistoryPlugin,
  filePath: string
): Promise<SnapshotRecord | null> {
  const adapter = plugin.app.vault.adapter;

  if (!(await adapter.exists(filePath))) {
    return null;
  }

  try {
    const json = await adapter.read(filePath);
    return normalizeRecord(JSON.parse(json) as Record<string, unknown>);
  } catch {
    return null;
  }
}

export async function deleteSnapshotFile(
  plugin: SaveHistoryPlugin,
  filePath: string
): Promise<boolean> {
  const adapter = plugin.app.vault.adapter;

  if (await adapter.exists(filePath)) {
    try {
      await adapter.remove(filePath);
      await removeEmptySnapshotDirs(plugin, filePath);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

export async function deleteOldestAutosaves(
  plugin: SaveHistoryPlugin,
  vaultRelativePath: string,
  keepCount: number
): Promise<void> {
  const snapshots = await listSnapshotsForFile(plugin, vaultRelativePath);
  const autosaves = snapshots.filter(s => s.name === "autosave");

  if (autosaves.length <= keepCount) return;

  const toDelete = autosaves.slice(keepCount);
  for (const s of toDelete) {
    await deleteSnapshotFile(plugin, s.filePath);
  }
}

async function removeEmptySnapshotDirs(plugin: SaveHistoryPlugin, filePath: string) {
  const adapter = plugin.app.vault.adapter;
  const root = getSnapshotRoot(plugin);

  // Walk upward from the deleted file's folder, removing empty dirs,
  // but never delete the configured snapshot root itself.
  const parts = filePath.replace(/\\/g, "/").split("/");
  parts.pop();
  let dir = parts.join("/");

  while (dir && dir !== root && dir.startsWith(root + "/")) {
    if (!(await adapter.exists(dir))) break;

    let listResult: { files: string[]; folders: string[] } | undefined;
    try {
      listResult = await adapter.list(dir);
    } catch {
      break;
    }

    const remainingFiles = (listResult.files || []).filter((p: string) => {
      const name = p.replace(/\\/g, "/").split("/").pop() || "";
      return !name.startsWith(".");
    });
    const remainingFolders = (listResult.folders || []).filter((p: string) => {
      const name = p.replace(/\\/g, "/").split("/").pop() || "";
      return !name.startsWith(".");
    });

    if (remainingFiles.length > 0 || remainingFolders.length > 0) break;

    try {
      await adapter.rmdir(dir, false);
    } catch {
      break;
    }

    dir = dir.split("/").slice(0, -1).join("/");
  }
}

export async function updateSnapshotLabel(
  plugin: SaveHistoryPlugin,
  filePath: string,
  newLabel: string
): Promise<boolean> {
  const adapter = plugin.app.vault.adapter;

  if (await adapter.exists(filePath)) {
    try {
      const json = await adapter.read(filePath);
      const record = normalizeRecord(JSON.parse(json) as Record<string, unknown>);
      record.name = newLabel;
      await adapter.write(filePath, JSON.stringify(record, null, 2));
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

export async function toggleSnapshotFavorite(
  plugin: SaveHistoryPlugin,
  filePath: string
): Promise<boolean> {
  const adapter = plugin.app.vault.adapter;
  if (await adapter.exists(filePath)) {
    try {
      const json = await adapter.read(filePath);
      const record = normalizeRecord(JSON.parse(json) as Record<string, unknown>);
      record.favorite = !record.favorite;
      await adapter.write(filePath, JSON.stringify(record, null, 2));
      return record.favorite;
    } catch {
      return false;
    }
  }
  return false;
}

export async function savePreRestoreBackup(
  plugin: SaveHistoryPlugin,
  vaultRelativePath: string,
  content: string
) {
  const dirPath = getSnapshotDirPath(plugin, vaultRelativePath);
  const adapter = plugin.app.vault.adapter;

  // If a pre-restore backup already exists, don't overwrite it —
  // preserve the original unsaved content until the user explicitly restores it.
  if (await adapter.exists(dirPath)) {
    try {
      const listResult = await adapter.list(dirPath);
      for (const p of listResult.files || []) {
        const fullPath = p.replace(/\\/g, "/");
        const fullVaultPath = fullPath.startsWith(dirPath) ? fullPath : `${dirPath}/${fullPath}`;
        if (fullVaultPath.endsWith(".json")) {
          try {
            const json = await adapter.read(fullVaultPath);
            const record = normalizeRecord(JSON.parse(json) as Record<string, unknown>);
            if (record.name === "pre-restore") {
              return;
            }
          } catch {
            // ignore
          }
        }
      }
    } catch {
      // ignore
    }
  }

  const timestamp = new Date().toISOString();
  await saveSnapshotContent(plugin, vaultRelativePath, timestamp, content, "pre-restore");
}

async function resolvePath(adapter: DataAdapter, path: string): Promise<string | null> {
  const parts = path.replace(/\\/g, "/").split("/").filter(p => p);
  let current = "";
  for (const part of parts) {
    current = current ? `${current}/${part}` : part;
    if (!(await adapter.exists(current))) {
      return null;
    }
  }
  return current || null;
}

export async function renameSnapshotFolder(adapter: DataAdapter, oldName: string, newName: string): Promise<boolean> {
  if (oldName === newName) return true;

  const resolvedOld = await resolvePath(adapter, oldName);
  if (!resolvedOld) return true;

  const parentDir = newName.substring(0, newName.lastIndexOf("/"));
  if (parentDir) {
    const parts = parentDir.replace(/\\/g, "/").split("/").filter(p => p);
    let currentPath = "";
    for (const part of parts) {
      currentPath = currentPath ? `${currentPath}/${part}` : part;
      if (!(await adapter.exists(currentPath))) {
        try {
          await adapter.mkdir(currentPath);
        } catch {
          // ignore
        }
      }
    }
  }

  try {
    await adapter.rename(resolvedOld, newName);

    if (resolvedOld !== newName && await adapter.exists(resolvedOld)) {
      try {
        await adapter.remove(resolvedOld);
      } catch {
        // ignore — best effort cleanup
      }
    }

    const oldParent = resolvedOld.substring(0, resolvedOld.lastIndexOf("/"));
    if (oldParent) {
      let dir = oldParent;
      while (dir) {
        if (!(await adapter.exists(dir))) break;
        let listResult: { files: string[]; folders: string[] } | undefined;
        try {
          listResult = await adapter.list(dir);
        } catch {
          break;
        }
        const files = listResult.files || [];
        const folders = listResult.folders || [];
        if (files.length > 0 || folders.length > 0) break;
        const parent = dir.split("/").slice(0, -1).join("/");
        try {
          await adapter.rmdir(dir, false);
        } catch {
          break;
        }
        if (parent === dir) break;
        dir = parent;
      }
    }

    return true;
  } catch {
    return false;
  }
}

export async function deleteSnapshotDirForFile(
  plugin: SaveHistoryPlugin,
  vaultRelativePath: string
): Promise<void> {
  const dirPath = getSnapshotDirPath(plugin, vaultRelativePath);
  const adapter = plugin.app.vault.adapter;

  if (!(await adapter.exists(dirPath))) return;

  let listResult: { files: string[]; folders: string[] } | undefined;
  try {
    listResult = await adapter.list(dirPath);
  } catch {
    return;
  }

  for (const p of listResult.files || []) {
    const fullPath = p.replace(/\\/g, "/");
    const fullVaultPath = fullPath.startsWith(dirPath) ? fullPath : `${dirPath}/${fullPath}`;
    try {
      await adapter.remove(fullVaultPath);
    } catch {
      // ignore
    }
  }

  for (const p of listResult.folders || []) {
    const fullPath = p.replace(/\\/g, "/");
    const fullVaultPath = fullPath.startsWith(dirPath) ? fullPath : `${dirPath}/${fullPath}`;
    try {
      await adapter.rmdir(fullVaultPath, false);
    } catch {
      // ignore
    }
  }

  try {
    await adapter.rmdir(dirPath, false);
  } catch {
    // ignore
  }

  const parentDir = dirPath.substring(0, dirPath.lastIndexOf("/"));
  await removeEmptyParentDirs(plugin, parentDir);
}

export function getExportFolderPath(plugin: SaveHistoryPlugin): string {
  return plugin.settings.exportFolder || "Exported versions";
}

export async function ensureExportDir(plugin: SaveHistoryPlugin): Promise<void> {
  const dirPath = getExportFolderPath(plugin);
  const adapter = plugin.app.vault.adapter;

  const parts = dirPath.split("/");
  let currentPath = "";
  for (const part of parts) {
    if (!part) continue;
    currentPath = currentPath ? `${currentPath}/${part}` : part;
    if (!(await adapter.exists(currentPath))) {
      try {
        await adapter.mkdir(currentPath);
      } catch {
        // concurrent creation
      }
    }
  }
}

export async function exportSnapshotToVault(
  plugin: SaveHistoryPlugin,
  fileName: string,
  content: string
): Promise<void> {
  const dirPath = getExportFolderPath(plugin);
  const filePath = `${dirPath}/${fileName}`;
  const adapter = plugin.app.vault.adapter;

  const lastSlash = filePath.lastIndexOf("/");
  if (lastSlash > 0) {
    const parentDir = filePath.substring(0, lastSlash);
    const parts = parentDir.split("/");
    let currentPath = "";
    for (const part of parts) {
      if (!part) continue;
      currentPath = currentPath ? `${currentPath}/${part}` : part;
      if (!(await adapter.exists(currentPath))) {
        try {
          await adapter.mkdir(currentPath);
        } catch {
          // concurrent creation
        }
      }
    }
  }

  await adapter.write(filePath, content);
}

export async function renameExportFolder(adapter: DataAdapter, oldName: string, newName: string): Promise<boolean> {
  if (oldName === newName) return true;

  const resolvedOld = await resolvePath(adapter, oldName);
  if (!resolvedOld) return true;

  const parentDir = newName.substring(0, newName.lastIndexOf("/"));
  if (parentDir) {
    const parts = parentDir.replace(/\\/g, "/").split("/").filter(p => p);
    let currentPath = "";
    for (const part of parts) {
      currentPath = currentPath ? `${currentPath}/${part}` : part;
      if (!(await adapter.exists(currentPath))) {
        try {
          await adapter.mkdir(currentPath);
        } catch {
          // ignore
        }
      }
    }
  }

  try {
    await adapter.rename(resolvedOld, newName);

    if (resolvedOld !== newName && await adapter.exists(resolvedOld)) {
      try {
        await adapter.remove(resolvedOld);
      } catch {
        // ignore — best effort cleanup
      }
    }

    const oldParent = resolvedOld.substring(0, resolvedOld.lastIndexOf("/"));
    if (oldParent) {
      let dir = oldParent;
      while (dir) {
        if (!(await adapter.exists(dir))) break;
        let listResult: { files: string[]; folders: string[] } | undefined;
        try {
          listResult = await adapter.list(dir);
        } catch {
          break;
        }
        const files = listResult.files || [];
        const folders = listResult.folders || [];
        if (files.length > 0 || folders.length > 0) break;
        const parent = dir.split("/").slice(0, -1).join("/");
        try {
          await adapter.rmdir(dir, false);
        } catch {
          break;
        }
        if (parent === dir) break;
        dir = parent;
      }
    }

    return true;
  } catch {
    return false;
  }
}

export async function renameTempVersionFolder(adapter: DataAdapter, oldName: string, newName: string): Promise<boolean> {
  if (oldName === newName) return true;

  const resolvedOld = await resolvePath(adapter, oldName);
  if (!resolvedOld) return true;

  const parentDir = newName.substring(0, newName.lastIndexOf("/"));
  if (parentDir) {
    const parts = parentDir.replace(/\\/g, "/").split("/").filter(p => p);
    let currentPath = "";
    for (const part of parts) {
      currentPath = currentPath ? `${currentPath}/${part}` : part;
      if (!(await adapter.exists(currentPath))) {
        try {
          await adapter.mkdir(currentPath);
        } catch {
          // ignore
        }
      }
    }
  }

  try {
    await adapter.rename(resolvedOld, newName);

    if (resolvedOld !== newName && await adapter.exists(resolvedOld)) {
      try {
        await adapter.remove(resolvedOld);
      } catch {
        // ignore — best effort cleanup
      }
    }

    const oldParent = resolvedOld.substring(0, resolvedOld.lastIndexOf("/"));
    if (oldParent) {
      let dir = oldParent;
      while (dir) {
        if (!(await adapter.exists(dir))) break;
        let listResult: { files: string[]; folders: string[] } | undefined;
        try {
          listResult = await adapter.list(dir);
        } catch {
          break;
        }
        const files = listResult.files || [];
        const folders = listResult.folders || [];
        if (files.length > 0 || folders.length > 0) break;
        const parent = dir.split("/").slice(0, -1).join("/");
        try {
          await adapter.rmdir(dir, false);
        } catch {
          break;
        }
        if (parent === dir) break;
        dir = parent;
      }
    }

    return true;
  } catch {
    return false;
  }
}

export function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function createSearchRegex(query: string): RegExp {
  if (!query) return /(?!)/gi;

  if (query.includes("*") || query.includes("?") || query.includes("\\")) {
    let pattern = "";
    for (let i = 0; i < query.length; i++) {
      const c = query[i];
      if (c === "\\" && i + 1 < query.length) {
        const next = query[i + 1];
        if (next === "?") { pattern += "\\?"; i++; }
        else if (next === "*") { pattern += "\\*"; i++; }
        else if (next === "\\") { pattern += "\\\\"; i++; }
        else { pattern += "\\\\"; }
      } else if (c === "?") {
        pattern += ".";
      } else if (c === "*") {
        pattern += ".*";
      } else {
        pattern += /[.+^${}()|[\]\\]/.test(c) ? "\\" + c : c;
      }
    }
    return new RegExp(pattern, "gi");
  }

  try {
    return new RegExp(query, "gi");
  } catch {
    return new RegExp(escapeRegex(query), "gi");
  }
}

function getMatchRanges(content: string, query: string): { start: number; end: number }[] {
  if (!query || !content) return [];

  const regex = createSearchRegex(query);

  const ranges: { start: number; end: number }[] = [];
  let match: RegExpExecArray | null;
  while ((match = regex.exec(content)) !== null) {
    ranges.push({ start: match.index, end: match.index + match[0].length });
    if (match.index === regex.lastIndex) regex.lastIndex++;
  }

  return ranges;
}

function generateSnippet(content: string, query: string): string {
  const ranges = getMatchRanges(content, query);
  if (ranges.length === 0) return content.slice(0, 200);

  const first = ranges[0];
  const snippetLen = 200;
  const halfSnippet = Math.floor(snippetLen / 2);
  let start = Math.max(0, first.start - halfSnippet);
  let end = Math.min(content.length, first.end + halfSnippet);

  let snippet = content.slice(start, end);
  if (start > 0) snippet = "\u2026" + snippet;
  if (end < content.length) snippet = snippet + "\u2026";

  return snippet;
}

export function derivePathFromSnapshotFile(plugin: SaveHistoryPlugin, filePath: string): string {
  const root = getSnapshotRoot(plugin);
  const normalized = filePath.replace(/\\/g, "/");
  const prefix = root + "/";
  if (!normalized.startsWith(prefix)) return "";
  const afterRoot = normalized.slice(prefix.length);
  const lastSlash = afterRoot.lastIndexOf("/");
  if (lastSlash < 0) return "";
  return afterRoot.slice(0, lastSlash);
}

export type SearchMatch = SnapshotRecord & {
  filePath: string;
  path: string;
  snippet: string;
  isCurrentFile: boolean;
};

export async function searchSnapshots(
  plugin: SaveHistoryPlugin,
  query: string
): Promise<SearchMatch[]> {
  if (!query.trim()) return [];

  const root = getSnapshotRoot(plugin);
  const adapter = plugin.app.vault.adapter;
  const results: SearchMatch[] = [];
  const queryTrimmed = query.trim();
  const currentFilePath = plugin.getActiveFile()?.path ?? "";

  await walkJsonFiles(adapter, root, async (filePath) => {
    try {
      const json = await adapter.read(filePath);
      const record = normalizeRecord(JSON.parse(json) as Record<string, unknown>);
      const derivedPath = derivePathFromSnapshotFile(plugin, filePath);

      const ranges = getMatchRanges(record.content, queryTrimmed);
      if (ranges.length > 0) {
        const snippet = generateSnippet(record.content, queryTrimmed);
        results.push({
          ...record,
          filePath,
          path: derivedPath,
          snippet,
          isCurrentFile: derivedPath === currentFilePath,
        });
        return;
      }

      if (getMatchRanges(derivedPath, queryTrimmed).length > 0) {
        results.push({
          ...record,
          filePath,
          path: derivedPath,
          snippet: derivedPath,
          isCurrentFile: derivedPath === currentFilePath,
        });
        return;
      }

      const localTimeStr = new Date(record.timestamp).toLocaleString();
      if (getMatchRanges(localTimeStr, queryTrimmed).length > 0) {
        results.push({
          ...record,
          filePath,
          path: derivedPath,
          snippet: localTimeStr,
          isCurrentFile: derivedPath === currentFilePath,
        });
        return;
      }
    } catch {
      // skip invalid files
    }
  });

  results.sort((a, b) => {
    if (a.isCurrentFile !== b.isCurrentFile) {
      return a.isCurrentFile ? -1 : 1;
    }
    if (!!a.favorite !== !!b.favorite) {
      return a.favorite ? -1 : 1;
    }
    return a.timestamp > b.timestamp ? -1 : 1;
  });

  return results;
}

export async function removeEmptyParentDirs(plugin: SaveHistoryPlugin, dirPath: string) {
  const snapshotRoot = getSnapshotRoot(plugin);
  let currentDir = dirPath.replace(/\\/g, "/");

  while (currentDir && currentDir !== snapshotRoot && currentDir.startsWith(snapshotRoot + "/")) {
    if (!(await plugin.app.vault.adapter.exists(currentDir))) break;

    let isDirEmpty = false;
    try {
      const listResult = await plugin.app.vault.adapter.list(currentDir);
      const files = listResult.files || [];
      const folders = listResult.folders || [];
      isDirEmpty = files.length === 0 && folders.length === 0;
    } catch {
      break;
    }

    if (!isDirEmpty) break;

    try {
      await plugin.app.vault.adapter.rmdir(currentDir, false);
    } catch {
      break;
    }

    currentDir = currentDir.split("/").slice(0, -1).join("/");
  }
}

async function walkJsonFiles(
  adapter: DataAdapter,
  dirPath: string,
  callback: (filePath: string) => Promise<void>
): Promise<void> {
  if (!(await adapter.exists(dirPath))) return;

  const jsonFiles: string[] = [];
  const stack = [dirPath];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let listResult: { files: string[]; folders: string[] };
    try {
      listResult = await adapter.list(current);
    } catch {
      continue;
    }

    for (const folder of listResult.folders || []) {
      const full = folder.replace(/\\/g, "/");
      stack.push(full.startsWith(current) ? full : `${current}/${full}`);
    }

    for (const file of listResult.files || []) {
      const full = file.replace(/\\/g, "/");
      const fullPath = full.startsWith(current) ? full : `${current}/${full}`;
      if (fullPath.endsWith(".json")) {
        jsonFiles.push(fullPath);
      }
    }
  }

  await Promise.all(jsonFiles.map(callback));
}

export async function writeTempVersionFile(
  plugin: SaveHistoryPlugin,
  sourceFilePath: string,
  timestamp: string,
  content: string
): Promise<string> {
  const root = getSnapshotRoot(plugin);
  const tmpDir = `${root}/.tmp`;
  const adapter = plugin.app.vault.adapter;

  if (!(await adapter.exists(tmpDir))) {
    await adapter.mkdir(tmpDir);
  }

  const sourceName = sourceFilePath.split("/").pop() || "unknown";
  const baseName = sourceName.replace(/\.[^.]+$/, "");
  const ext = sourceName.includes(".") ? sourceName.split(".").pop()! : "md";
  const safeTs = timestamp.replace(/:/g, "-");
  const random = Math.random().toString(36).substring(2, 8);
  const fileName = `${baseName}_${safeTs}_${random}.${ext}`;
  const filePath = `${tmpDir}/${fileName}`;

  await adapter.write(filePath, content);
  return filePath;
}

export async function deleteTempVersionFile(
  plugin: SaveHistoryPlugin,
  tempFilePath: string
): Promise<void> {
  const adapter = plugin.app.vault.adapter;
  try {
    if (await adapter.exists(tempFilePath)) {
      await adapter.remove(tempFilePath);
    }
  } catch {
    // ignore
  }
}

export type DeletedHistoryEntry = {
  path: string;
  deletedAt: string;
};

export type DeletedHistoryInfo = DeletedHistoryEntry & {
  versionCount: number;
  latestTimestamp: string | null;
};

export type HistoryReconnectResult = {
  from: string;
  to: string;
};

const DELETED_HISTORY_INDEX = ".deleted.json";
const DEFAULT_RETENTION_DAYS = 7;
const MIN_RECONNECT_CONTENT_LENGTH = 20;
const MAX_RECONNECT_DELETED_AGE_MS = 24 * 60 * 60 * 1000;

let deletedEntriesCache: Map<string, string> | null = null;
let deletedEntriesRoot: string | null = null;
let deletedEntriesLoad: Promise<Map<string, string>> | null = null;
let deletedEntriesLoadRoot: string | null = null;
let deletedSaveTimer: number | null = null;
let deletedSaveChain: Promise<void> = Promise.resolve();

function normalizeVaultPath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\/+/, "");
}

function isSafeVaultPath(path: string): boolean {
  if (!path) return false;
  return path.split("/").every((part) => part.length > 0 && part !== "." && part !== "..");
}

function normalizeSnapshotContent(content: string): string {
  return content.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
}

function getPathExtension(path: string): string {
  const name = path.split("/").pop() || "";
  const dot = name.lastIndexOf(".");
  return dot >= 0 ? name.substring(dot + 1).toLowerCase() : "";
}

function getDeletedHistoryIndexPath(plugin: SaveHistoryPlugin): string {
  return `${getSnapshotRoot(plugin)}/${DELETED_HISTORY_INDEX}`;
}

export function getDeletedHistoryRetentionDays(plugin: SaveHistoryPlugin): number {
  const value = Number(plugin.settings.deletedHistoryRetentionDays);
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : DEFAULT_RETENTION_DAYS;
}

async function ensureSnapshotRootDir(plugin: SaveHistoryPlugin): Promise<void> {
  const adapter = plugin.app.vault.adapter;
  const root = normalizeVaultPath(getSnapshotRoot(plugin));
  const parts = root.split("/").filter((part) => part.length > 0);
  let current = "";
  for (const part of parts) {
    current = current ? `${current}/${part}` : part;
    if (!(await adapter.exists(current))) {
      try {
        await adapter.mkdir(current);
      } catch {
        // Another snapshot write may have created the folder concurrently
      }
    }
  }
}

async function loadDeletedHistoryEntries(plugin: SaveHistoryPlugin): Promise<Map<string, string>> {
  const root = normalizeVaultPath(getSnapshotRoot(plugin));
  if (deletedEntriesCache && deletedEntriesRoot === root) {
    return deletedEntriesCache;
  }
  if (deletedEntriesLoad && deletedEntriesLoadRoot === root) {
    return deletedEntriesLoad;
  }

  const promise = (async () => {
    const entries = new Map<string, string>();
    const adapter = plugin.app.vault.adapter;
    const indexPath = getDeletedHistoryIndexPath(plugin);

    try {
      if (await adapter.exists(indexPath)) {
        const raw = JSON.parse(await adapter.read(indexPath)) as unknown;
        const list = Array.isArray(raw)
          ? raw
          : raw && typeof raw === "object" && Array.isArray((raw as { entries?: unknown }).entries)
            ? (raw as { entries: unknown[] }).entries
            : [];

        for (const item of list) {
          if (!item || typeof item !== "object") continue;
          const record = item as Record<string, unknown>;
          const path = typeof record.path === "string" ? normalizeVaultPath(record.path) : "";
          if (!path || !isSafeVaultPath(path)) continue;
          const deletedAt = typeof record.deletedAt === "string" ? record.deletedAt : "";
          entries.set(
            path,
            Number.isFinite(Date.parse(deletedAt)) ? deletedAt : new Date().toISOString()
          );
        }
      }
    } catch {
      // A corrupt index must never trigger history deletion
    }

    if (normalizeVaultPath(getSnapshotRoot(plugin)) === root) {
      deletedEntriesCache = entries;
      deletedEntriesRoot = root;
    }
    return entries;
  })();

  deletedEntriesLoad = promise;
  deletedEntriesLoadRoot = root;
  try {
    return await promise;
  } finally {
    if (deletedEntriesLoad === promise) {
      deletedEntriesLoad = null;
      deletedEntriesLoadRoot = null;
    }
  }
}

function scheduleDeletedIndexSave(plugin: SaveHistoryPlugin): void {
  if (deletedSaveTimer !== null) return;

  deletedSaveTimer = window.setTimeout(() => {
    deletedSaveTimer = null;
    deletedSaveChain = deletedSaveChain
      .then(() => persistDeletedHistoryIndex(plugin))
      .catch(() => {});
  }, 150);
}

async function persistDeletedHistoryIndex(plugin: SaveHistoryPlugin): Promise<void> {
  const root = normalizeVaultPath(getSnapshotRoot(plugin));
  const entries = deletedEntriesCache;
  if (!entries || deletedEntriesRoot !== root) return;

  const list = [...entries.entries()]
    .map(([path, deletedAt]) => ({ path, deletedAt }))
    .sort((a, b) => a.deletedAt.localeCompare(b.deletedAt));

  await ensureSnapshotRootDir(plugin);
  await plugin.app.vault.adapter.write(
    getDeletedHistoryIndexPath(plugin),
    JSON.stringify({ version: 1, entries: list }, null, 2)
  );
}

export async function flushDeletedHistoryIndex(plugin: SaveHistoryPlugin): Promise<void> {
  if (deletedSaveTimer !== null) {
    window.clearTimeout(deletedSaveTimer);
    deletedSaveTimer = null;
    deletedSaveChain = deletedSaveChain
      .then(() => persistDeletedHistoryIndex(plugin))
      .catch(() => {});
  }
  await deletedSaveChain;
}

export function resetDeletedHistoryCache(): void {
  if (deletedSaveTimer !== null) {
    window.clearTimeout(deletedSaveTimer);
    deletedSaveTimer = null;
  }
  deletedEntriesCache = null;
  deletedEntriesRoot = null;
  deletedEntriesLoad = null;
  deletedEntriesLoadRoot = null;
}

export async function markHistoryDeleted(
  plugin: SaveHistoryPlugin,
  vaultRelativePath: string
): Promise<boolean> {
  const path = normalizeVaultPath(vaultRelativePath);
  if (!path) return false;
  if (plugin.app.vault.getAbstractFileByPath(path)) return false;

  const adapter = plugin.app.vault.adapter;
  if (!(await adapter.exists(getSnapshotDirPath(plugin, path)))) return false;

  const entries = await loadDeletedHistoryEntries(plugin);
  entries.set(path, new Date().toISOString());
  scheduleDeletedIndexSave(plugin);
  return true;
}

export async function unmarkHistoryDeleted(
  plugin: SaveHistoryPlugin,
  vaultRelativePath: string
): Promise<void> {
  const path = normalizeVaultPath(vaultRelativePath);
  if (!path) return;

  const entries = await loadDeletedHistoryEntries(plugin);
  if (entries.delete(path)) {
    scheduleDeletedIndexSave(plugin);
  }
}

export async function renameDeletedHistoryPrefix(
  plugin: SaveHistoryPlugin,
  oldPrefixPath: string,
  newPrefixPath: string
): Promise<void> {
  const oldPrefix = normalizeVaultPath(oldPrefixPath).replace(/\/+$/, "");
  const newPrefix = normalizeVaultPath(newPrefixPath).replace(/\/+$/, "");
  if (!oldPrefix || oldPrefix === newPrefix) return;

  const entries = await loadDeletedHistoryEntries(plugin);
  let changed = false;
  for (const [path, deletedAt] of [...entries.entries()]) {
    if (path === oldPrefix || path.startsWith(oldPrefix + "/")) {
      entries.delete(path);
      entries.set(newPrefix + path.substring(oldPrefix.length), deletedAt);
      changed = true;
    }
  }
  if (changed) scheduleDeletedIndexSave(plugin);
}

async function movePerFileSettings(
  plugin: SaveHistoryPlugin,
  fromPath: string,
  toPath: string
): Promise<void> {
  const perFile = plugin.settings.perFileSettings;
  if (!perFile[fromPath] || perFile[toPath]) return;

  perFile[toPath] = perFile[fromPath];
  delete perFile[fromPath];
  try {
    await plugin.saveSettings();
  } catch {
    // The history is already reconnected; losing the per-file override is not data loss
  }
}

async function listSnapshotJsonFiles(
  plugin: SaveHistoryPlugin,
  dirPath: string
): Promise<string[]> {  let listResult: { files: string[]; folders: string[] } | undefined;
  try {
    listResult = await plugin.app.vault.adapter.list(dirPath);
  } catch {
    return [];
  }

  return (listResult.files || [])
    .map((filePath) => filePath.replace(/\\/g, "/"))
    .map((filePath) => (filePath.startsWith(dirPath) ? filePath : `${dirPath}/${filePath}`))
    .filter((filePath) => filePath.endsWith(".json"))
    .sort();
}

export async function listDeletedHistories(plugin: SaveHistoryPlugin): Promise<DeletedHistoryInfo[]> {
  const entries = await loadDeletedHistoryEntries(plugin);
  const adapter = plugin.app.vault.adapter;
  const result: DeletedHistoryInfo[] = [];
  let changed = false;

  for (const [path, deletedAt] of [...entries.entries()]) {
    if (plugin.app.vault.getAbstractFileByPath(path)) {
      entries.delete(path);
      changed = true;
      continue;
    }

    const dirPath = getSnapshotDirPath(plugin, path);
    if (!(await adapter.exists(dirPath))) {
      entries.delete(path);
      changed = true;
      continue;
    }

    const files = await listSnapshotJsonFiles(plugin, dirPath);
    if (files.length === 0) continue;

    const latest = await readSnapshotContent(plugin, files[files.length - 1]);
    result.push({
      path,
      deletedAt,
      versionCount: files.length,
      latestTimestamp: latest?.timestamp ?? null,
    });
  }

  if (changed) scheduleDeletedIndexSave(plugin);
  result.sort((a, b) => b.deletedAt.localeCompare(a.deletedAt));
  return result;
}

export async function cleanupDeletedHistories(plugin: SaveHistoryPlugin): Promise<number> {
  const entries = await loadDeletedHistoryEntries(plugin);
  if (entries.size === 0) return 0;

  const adapter = plugin.app.vault.adapter;
  const retentionDays = getDeletedHistoryRetentionDays(plugin);
  const retentionMs = retentionDays > 0 ? retentionDays * 24 * 60 * 60 * 1000 : 0;
  const now = Date.now();
  let changed = false;
  let purged = 0;

  for (const [path, deletedAt] of [...entries.entries()]) {
    if (plugin.app.vault.getAbstractFileByPath(path)) {
      entries.delete(path);
      changed = true;
      continue;
    }

    const dirPath = getSnapshotDirPath(plugin, path);
    if (!(await adapter.exists(dirPath))) {
      entries.delete(path);
      changed = true;
      continue;
    }

    if (retentionMs <= 0) continue;

    const deletedMs = Date.parse(deletedAt);
    if (!Number.isFinite(deletedMs)) {
      entries.set(path, new Date().toISOString());
      changed = true;
      continue;
    }
    if (now - deletedMs < retentionMs) continue;

    await deleteSnapshotDirForFile(plugin, path);
    if (!(await adapter.exists(dirPath))) {
      entries.delete(path);
      changed = true;
      purged++;
    }
  }

  if (changed) scheduleDeletedIndexSave(plugin);
  return purged;
}

export async function scanOrphanedHistories(plugin: SaveHistoryPlugin): Promise<number> {
  const adapter = plugin.app.vault.adapter;
  const root = normalizeVaultPath(getSnapshotRoot(plugin));
  if (!root || !(await adapter.exists(root))) return 0;

  const entries = await loadDeletedHistoryEntries(plugin);
  let changed = false;
  let added = 0;
  const stack: string[] = [root];

  while (stack.length > 0) {
    const dirPath = stack.pop()!;
    let listResult: { files: string[]; folders: string[] } | undefined;
    try {
      listResult = await adapter.list(dirPath);
    } catch {
      continue;
    }

    const files = (listResult.files || [])
      .map((filePath) => filePath.replace(/\\/g, "/"))
      .map((filePath) => (filePath.startsWith(dirPath) ? filePath : `${dirPath}/${filePath}`));
    const hasSnapshots = files.some((filePath) => filePath.endsWith(".json"));

    if (hasSnapshots) {
      const relative = dirPath === root ? "" : dirPath.slice(root.length + 1);
      const isHidden = relative.split("/").some((part) => part.startsWith("."));
      if (relative && !isHidden) {
        const note = plugin.app.vault.getAbstractFileByPath(relative);
        if (!note) {
          if (!entries.has(relative)) {
            entries.set(relative, new Date().toISOString());
            changed = true;
            added++;
          }
        } else if (entries.delete(relative)) {
          changed = true;
        }
      }
    }

    for (const folder of listResult.folders || []) {
      const full = folder.replace(/\\/g, "/");
      const fullPath = full.startsWith(dirPath) ? full : `${dirPath}/${full}`;
      const relative = fullPath.slice(root.length + 1);
      const isHidden = relative.split("/").some((part) => part.startsWith("."));
      if (!isHidden) stack.push(fullPath);
    }
  }

  if (changed) scheduleDeletedIndexSave(plugin);
  return added;
}

export async function tryReconnectHistory(
  plugin: SaveHistoryPlugin,
  file: TFile
): Promise<HistoryReconnectResult | null> {
  const adapter = plugin.app.vault.adapter;
  const root = normalizeVaultPath(getSnapshotRoot(plugin));
  if (file.path === root || file.path.startsWith(root + "/")) return null;

  const tempRoot = normalizeVaultPath(plugin.settings.tempVersionFolder || "");
  if (tempRoot && (file.path === tempRoot || file.path.startsWith(tempRoot + "/"))) return null;

  const exportRoot = normalizeVaultPath(plugin.settings.exportFolder || "");
  if (exportRoot && (file.path === exportRoot || file.path.startsWith(exportRoot + "/"))) return null;
  if ([...plugin.tempVersionFiles.values()].includes(file.path)) return null;
  if (!plugin.isExtensionAllowed(file.extension)) return null;

  const entries = await loadDeletedHistoryEntries(plugin);
  if (entries.size === 0) return null;

  const targetDir = getSnapshotDirPath(plugin, file.path);
  if (await adapter.exists(targetDir)) return null;

  let current = "";
  try {
    current = await plugin.app.vault.read(file);
  } catch {
    return null;
  }

  const normalizedContent = normalizeSnapshotContent(current);
  if (!normalizedContent.trim() || normalizedContent.length < MIN_RECONNECT_CONTENT_LENGTH) {
    return null;
  }

  const now = Date.now();
  const matches: DeletedHistoryEntry[] = [];
  let changed = false;

  for (const [path, deletedAt] of [...entries.entries()]) {
    if (path === file.path) {
      entries.delete(path);
      changed = true;
      continue;
    }
    if (plugin.app.vault.getAbstractFileByPath(path)) continue;
    if (getPathExtension(path) !== file.extension.toLowerCase()) continue;

    const deletedMs = Date.parse(deletedAt);
    if (!Number.isFinite(deletedMs) || now - deletedMs > MAX_RECONNECT_DELETED_AGE_MS) continue;

    const sourceDir = getSnapshotDirPath(plugin, path);
    if (!(await adapter.exists(sourceDir))) {
      entries.delete(path);
      changed = true;
      continue;
    }

    const snapshots = await listSnapshotsForFile(plugin, path);
    if (snapshots.length === 0) continue;

    // A restore leaves the latest snapshot as the pre-restore backup,
    // so the file content may match any version rather than only the newest one.
    const contentMatches = snapshots.some(
      (snapshot) => normalizeSnapshotContent(snapshot.content) === normalizedContent
    );
    if (contentMatches) matches.push({ path, deletedAt });
  }

  if (changed) scheduleDeletedIndexSave(plugin);
  if (matches.length !== 1) return null;

  const match = matches[0];
  const sourceDir = getSnapshotDirPath(plugin, match.path);
  if (!(await adapter.exists(sourceDir))) return null;
  if (await adapter.exists(targetDir)) return null;

  const moved = await renameSnapshotFolder(adapter, sourceDir, targetDir);
  if (!moved) return null;

  entries.delete(match.path);
  scheduleDeletedIndexSave(plugin);
  await movePerFileSettings(plugin, match.path, file.path);
  return { from: match.path, to: file.path };
}

export async function deleteDeletedHistory(
  plugin: SaveHistoryPlugin,
  vaultRelativePath: string
): Promise<boolean> {
  const path = normalizeVaultPath(vaultRelativePath);
  if (!path) return false;
  if (plugin.app.vault.getAbstractFileByPath(path)) return false;

  const adapter = plugin.app.vault.adapter;
  const dirPath = getSnapshotDirPath(plugin, path);
  if (!(await adapter.exists(dirPath))) {
    await unmarkHistoryDeleted(plugin, path);
    return true;
  }

  await deleteSnapshotDirForFile(plugin, path);
  if (await adapter.exists(dirPath)) return false;

  await unmarkHistoryDeleted(plugin, path);
  return true;
}

export async function restoreDeletedHistory(
  plugin: SaveHistoryPlugin,
  sourcePath: string,
  targetPath: string
): Promise<boolean> {
  const from = normalizeVaultPath(sourcePath);
  const to = normalizeVaultPath(targetPath);
  if (!from || !to) return false;
  if (plugin.app.vault.getAbstractFileByPath(from)) return false;

  const root = normalizeVaultPath(getSnapshotRoot(plugin));
  if (to === root || to.startsWith(root + "/")) return false;

  const tempRoot = normalizeVaultPath(plugin.settings.tempVersionFolder || "");
  if (tempRoot && (to === tempRoot || to.startsWith(tempRoot + "/"))) return false;

  const exportRoot = normalizeVaultPath(plugin.settings.exportFolder || "");
  if (exportRoot && (to === exportRoot || to.startsWith(exportRoot + "/"))) return false;

  const adapter = plugin.app.vault.adapter;
  const sourceDir = getSnapshotDirPath(plugin, from);
  const targetDir = getSnapshotDirPath(plugin, to);

  if (from === to) {
    await unmarkHistoryDeleted(plugin, from);
    return true;
  }
  if (!(await adapter.exists(sourceDir))) {
    await unmarkHistoryDeleted(plugin, from);
    return false;
  }
  if (await adapter.exists(targetDir)) return false;

  const moved = await renameSnapshotFolder(adapter, sourceDir, targetDir);
  if (!moved) return false;

  await unmarkHistoryDeleted(plugin, from);
  return true;
}


