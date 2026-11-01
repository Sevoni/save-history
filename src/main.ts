import { Notice, Plugin, TFile, TFolder, TAbstractFile, Menu, MenuItem, EventRef } from "obsidian";
import { setupVersioning } from "./versioning";
import { registerCommands, SaveHistoryView, PreviewTabView, VIEW_TYPE_SAVE_HISTORY, VIEW_TYPE_PREVIEW } from "./ui";
import { SaveHistorySettingTab } from "./settings";
import { setLanguage, translate, type Language } from "./locale";
import { getSnapshotDirPath, renameSnapshotFolder, removeEmptyParentDirs, listSnapshotsForFile, saveSnapshotContent, ensureExportDir, getExportFolderPath, markHistoryDeleted, unmarkHistoryDeleted, renameDeletedHistoryPrefix, cleanupDeletedHistories, scanOrphanedHistories, flushDeletedHistoryIndex, resetDeletedHistoryCache, tryReconnectHistory, getDeletedHistoryRetentionDays } from "./storage";
import { AutosaveManager } from "./autosave";

export type GroupByMode = "none" | "day" | "week" | "month" | "year";
type Versioning = ReturnType<typeof setupVersioning>;

export interface PerFileSettings {
  autosaveInterval?: number;
  autosaveOnTabClose?: boolean;
  maxAutosaveVersions?: number;
  groupBy?: GroupByMode;
}

export interface SaveHistorySettings {
  groupBy: GroupByMode;
  collapsedGroups: Record<string, boolean>;
  language: Language;
  snapshotFolder: string;
  exportFolder: string;
  tempVersionFolder: string;
  autosaveInterval: number;
  autosaveOnTabClose: boolean;
  maxAutosaveVersions: number;
  allowedExtensions: string;
  previewMode: "modal" | "tab";
  perFileSettings: Record<string, PerFileSettings>;
  deletedHistoryRetentionDays: number;
}

const DEFAULT_SETTINGS: SaveHistorySettings = {
  groupBy: "day",
  collapsedGroups: {},
  language: "system",
  snapshotFolder: ".versions(SH)",
  exportFolder: "Exported versions",
  tempVersionFolder: "Preview",
  autosaveInterval: 0,
  autosaveOnTabClose: false,
  maxAutosaveVersions: 0,
  allowedExtensions: "",
  previewMode: "modal",
  perFileSettings: {},
  deletedHistoryRetentionDays: 7,
};

export class SaveHistoryPlugin extends Plugin {
  settings: SaveHistorySettings = DEFAULT_SETTINGS;
  autosaveManager: AutosaveManager | null = null;
  versioning!: Versioning;
  tempVersionFiles: Map<string, string> = new Map();
  private lastActiveFile: TFile | null = null;
  private tabCloseEventRef: EventRef | null = null;
  private pendingDeletedNoticeNames: string[] = [];
  private deletedNoticeTimer: number | null = null;
  private reconnectTimers: Map<string, number> = new Map();
  private registeredCommandIds: string[] = [];

  async onload(): Promise<void> {
    await this.loadSettings();
    resetDeletedHistoryCache();

    this.versioning = setupVersioning(this);

    this.registerView(
      VIEW_TYPE_SAVE_HISTORY,
      (leaf) => new SaveHistoryView(leaf, this, this.versioning)
    );
    this.registerView(
      VIEW_TYPE_PREVIEW,
      (leaf) => new PreviewTabView(leaf, this)
    );

    this.registeredCommandIds = registerCommands(this, this.versioning);

    this.autosaveManager = new AutosaveManager(this, this.versioning);
    this.autosaveManager.start();

    this.registerTabCloseListener();

    this.registerEvent(
      this.app.workspace.on("active-leaf-change", () => {
        void this.cleanupTempVersionFiles();
      })
    );
    this.registerEvent(
      this.app.workspace.on("layout-change", () => {
        void this.cleanupTempVersionFiles();
      })
    );

    this.restoreTempVersionFiles();

    this.app.workspace.onLayoutReady(() => {
      void (async () => {
        await cleanupDeletedHistories(this);
        await scanOrphanedHistories(this);
      })().catch(() => {});
    });
    this.registerInterval(
      window.setInterval(() => {
        void cleanupDeletedHistories(this).catch(() => {});
      }, 24 * 60 * 60 * 1000)
    );

    this.addRibbonIcon("history", translate("viewTitle"), () => {
      void (async () => {
        let leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE_SAVE_HISTORY)[0];
        if (!leaf) {
          const rightLeaf = this.app.workspace.getRightLeaf(false);
          if (rightLeaf) {
            leaf = rightLeaf;
            await leaf.setViewState({
              type: VIEW_TYPE_SAVE_HISTORY,
              active: true,
            });
          }
        }
        if (leaf) {
          this.app.workspace.revealLeaf(leaf);
        }
      })();
    });

    this.addSettingTab(new SaveHistorySettingTab(this.app, this));

    this.registerEvent(
      this.app.vault.on("rename", async (file, oldPath) => {
        if (!(file instanceof TFile) && !(file instanceof TFolder)) return;
        if (file instanceof TFile && !this.isExtensionAllowed(file.extension)) return;

        const oldDir = getSnapshotDirPath(this, oldPath);
        const newDir = getSnapshotDirPath(this, file.path);

        // Don't await rename — it can be slow on Windows
        const renamePromise = renameSnapshotFolder(this.app.vault.adapter, oldDir, newDir);

        const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_SAVE_HISTORY);
        const refreshViews = () => {
          for (const leaf of leaves) {
            if (leaf.view instanceof SaveHistoryView) {
              void leaf.view.refresh();
            }
          }
        };
        refreshViews();

        const isFolder = file instanceof TFolder;
        const keysToUpdate: string[] = [];
        for (const key of Object.keys(this.settings.perFileSettings)) {
          if (isFolder) {
            if (key === oldPath || key.startsWith(oldPath + "/")) {
              keysToUpdate.push(key);
            }
          } else {
            if (key === oldPath) keysToUpdate.push(key);
          }
        }
        for (const key of keysToUpdate) {
          const newKey = isFolder
            ? file.path + key.substring(oldPath.length)
            : file.path;
          this.settings.perFileSettings[newKey] = this.settings.perFileSettings[key];
          delete this.settings.perFileSettings[key];
        }
        if (keysToUpdate.length > 0) await this.saveSettings();

        void renamePromise.then((renamed) => {
          refreshViews();
          if (renamed) {
            if (isFolder) {
              void renameDeletedHistoryPrefix(this, oldPath, file.path).catch(() => {});
            } else {
              void unmarkHistoryDeleted(this, oldPath).catch(() => {});
            }
          } else if (file instanceof TFile) {
            this.scheduleHistoryReconnect(file);
          }
        }).catch(() => {});

        if (file instanceof TFile) {
          void unmarkHistoryDeleted(this, file.path).catch(() => {});
        }

        const parentDir = oldDir.substring(0, oldDir.lastIndexOf("/"));
        void removeEmptyParentDirs(this, parentDir);
      })
    );
    this.registerEvent(
      this.app.vault.on("delete", (file) => {
        if (!(file instanceof TFile)) return;
        if (!this.isExtensionAllowed(file.extension)) return;
        void (async () => {
          const kept = await markHistoryDeleted(this, file.path);
          if (kept) this.queueHistoryKeptNotice(file.name);
        })().catch(() => {});
      })
    );
    this.registerEvent(
      this.app.vault.on("create", (file) => {
        if (!(file instanceof TFile)) return;
        if (!this.isExtensionAllowed(file.extension)) return;
        void unmarkHistoryDeleted(this, file.path).catch(() => {});
        this.scheduleHistoryReconnect(file);
      })
    );

    this.registerEvent(
      this.app.workspace.on("file-menu", (menu: Menu, file: TAbstractFile, _source: string) => {
        if (!(file instanceof TFile)) return;
        if (!this.isExtensionAllowed(file.extension)) return;

        menu.addItem((item: MenuItem) => {
          item.setTitle(translate("exportAllVersions")).setIcon("download").onClick(() => {
            void (async () => {
              const snapshots = await listSnapshotsForFile(this, file.path);
              if (snapshots.length === 0) {
                this.toast(translate("exportNoVersions"));
                return;
              }

              if (!this.app.isMobile) {
                const w = window as unknown as { showDirectoryPicker?: (opts: { mode: string }) => Promise<unknown> };
                if (typeof w.showDirectoryPicker === "function") {
                  try {
                    interface DirHandle {
                      getDirectoryHandle(name: string, opts?: { create?: boolean }): Promise<DirHandle>;
                      getFileHandle(name: string, opts?: { create?: boolean }): Promise<FileHandle>;
                    }
                    interface FileHandle {
                      createWritable(): Promise<{ write(data: string | BufferSource | Blob): Promise<void>; close(): Promise<void> }>;
                    }
                    const dirHandle = await w.showDirectoryPicker({ mode: "readwrite" }) as DirHandle;
                    const baseName = file.name.replace(/\.[^.]+$/, "");
                    const folderHandle = await dirHandle.getDirectoryHandle(baseName, { create: true });
                    for (const snap of snapshots) {
                      const d = new Date(snap.timestamp);
                      const safeTs = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}T${String(d.getHours()).padStart(2, "0")}-${String(d.getMinutes()).padStart(2, "0")}-${String(d.getSeconds()).padStart(2, "0")}`;
                      const fileName = `${snap.name}_${safeTs}.${file.extension}`;
                      const fh = await folderHandle.getFileHandle(fileName, { create: true });
                      const writable = await fh.createWritable();
                      await writable.write(snap.content);
                      await writable.close();
                    }
                    this.toast(translate("exportAllSuccess", { path: baseName }));
                    return;
                  } catch (e: unknown) {
                    if ((e as { name?: string })?.name === "AbortError") return;
                  }
                }
              }

              const baseName = file.name.replace(/\.[^.]+$/, "");
              const exportDir = getExportFolderPath(this);
              const adapter = this.app.vault.adapter;
              await ensureExportDir(this);
              for (const snap of snapshots) {
                const d = new Date(snap.timestamp);
                const safeTs = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}T${String(d.getHours()).padStart(2, "0")}-${String(d.getMinutes()).padStart(2, "0")}-${String(d.getSeconds()).padStart(2, "0")}`;
                const fileName = `${baseName}_${snap.name}_${safeTs}.${file.extension}`;
                await adapter.write(`${exportDir}/${fileName}`, snap.content);
              }
              this.toast(translate("exportAllSuccess", { path: exportDir }));
            })();
          });
        });

        menu.addItem((item: MenuItem) => {
          item.setTitle(translate("importVersions")).setIcon("upload").onClick(() => {
            const doc = activeDocument!;
            const input = createEl("input");
            input.type = "file";
            input.multiple = true;
            input.classList.add("sh-import-input");
            doc.body.appendChild(input);
            input.addEventListener("change", () => {
              void (async () => {
                try {
                  const fileList = input.files;
                  if (!fileList || fileList.length === 0) {
                    this.toast(translate("importNoFiles"));
                    return;
                  }
                  const now = Date.now();
                  for (let i = 0; i < fileList.length; i++) {
                    const f = fileList[i];
                    const raw = await f.text();
                    const nameOnly = f.name.replace(/^.*[\\/]/, "");
                    const nameNoExt = nameOnly.replace(/\.[^.]+$/, "").replace(/\.[^.]+$/, "");
                    const tsMatch = nameNoExt.match(/^(.+)_(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2})$/);
                    if (tsMatch) {
                      const reason = tsMatch[1];
                      const ts = new Date(tsMatch[2].replace(/T(\d{2})-(\d{2})-(\d{2})$/, "T$1:$2:$3")).toISOString();
                      await saveSnapshotContent(this, file.path, ts, raw, reason);
                    } else {
                      try {
                        const record = JSON.parse(raw) as Record<string, unknown>;
                        if (typeof record.content === "string" && typeof record.timestamp === "string") {
                          const ts = new Date(record.timestamp).toISOString();
                          await saveSnapshotContent(this, file.path, ts, record.content, typeof record.name === "string" ? record.name : typeof record.reason === "string" ? record.reason : "import");
                        } else {
                          const ts = new Date(now + i).toISOString();
                          await saveSnapshotContent(this, file.path, ts, raw, nameNoExt);
                        }
                      } catch {
                        const ts = new Date(now + i).toISOString();
                        await saveSnapshotContent(this, file.path, ts, raw, nameNoExt);
                      }
                    }
                  }
                  this.toast(translate("importSuccess"));
                  const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_SAVE_HISTORY);
                  for (const leaf of leaves) {
                    if (leaf.view instanceof SaveHistoryView) {
                      void leaf.view.refresh();
                    }
                  }
                } catch {
                  this.toast(translate("failedLoadSnapshot"));
                } finally {
                  input.remove();
                }
              })();
            });
            input.click();
          });
        });
      })
    );
  }

  private scheduleHistoryReconnect(file: TFile, attempt = 0): void {
    const existing = this.reconnectTimers.get(file.path);
    if (existing !== undefined) window.clearTimeout(existing);

    const timer = window.setTimeout(() => {
      this.reconnectTimers.delete(file.path);
      void (async () => {
        const result = await tryReconnectHistory(this, file);
        if (result) {
          this.toast(translate("historyReconnected", { from: result.from, to: result.to }));
          this.refreshHistoryViews();
          return;
        }
        if (attempt < 2 && this.app.vault.getAbstractFileByPath(file.path)) {
          this.scheduleHistoryReconnect(file, attempt + 1);
        }
      })().catch(() => {});
    }, attempt === 0 ? 600 : 1400);
    this.reconnectTimers.set(file.path, timer);
  }

  private queueHistoryKeptNotice(name: string): void {
    this.pendingDeletedNoticeNames.push(name);
    if (this.deletedNoticeTimer !== null) return;

    this.deletedNoticeTimer = window.setTimeout(() => {
      const names = this.pendingDeletedNoticeNames;
      this.pendingDeletedNoticeNames = [];
      this.deletedNoticeTimer = null;
      const days = getDeletedHistoryRetentionDays(this);
      if (names.length === 1) {
        this.toast(translate(days > 0 ? "historyKeptAfterDelete" : "historyKeptForever", { name: names[0], days }));
      } else {
        this.toast(translate(days > 0 ? "historyKeptAfterDeleteMany" : "historyKeptForeverMany", { n: names.length, days }));
      }
    }, 600);
  }

  private refreshHistoryViews(): void {
    const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_SAVE_HISTORY);
    for (const leaf of leaves) {
      if (leaf.view instanceof SaveHistoryView) {
        void leaf.view.refresh();
      }
    }
  }

  onunload() {
    this.unregisterTabCloseListener();
    this.autosaveManager?.stop();
    if (this.deletedNoticeTimer !== null) {
      window.clearTimeout(this.deletedNoticeTimer);
      this.deletedNoticeTimer = null;
    }
    for (const timer of this.reconnectTimers.values()) {
      window.clearTimeout(timer);
    }
    this.reconnectTimers.clear();
    void this.cleanupAllTempFiles();
    void flushDeletedHistoryIndex(this).catch(() => {});
  }

  registerTabCloseListener() {
    if (this.tabCloseEventRef) return;
    this.lastActiveFile = this.getActiveFile();
    this.tabCloseEventRef = this.app.workspace.on("active-leaf-change", () => {
      const file = this.getActiveFile();
      if (this.lastActiveFile && this.lastActiveFile !== file) {
        if (![...this.tempVersionFiles.values()].includes(this.lastActiveFile.path)) {
          this.autosaveManager?.saveOnTabClose(this.lastActiveFile).catch(() => {});
        }
      }
      this.lastActiveFile = file;
    });
    this.registerEvent(this.tabCloseEventRef);
  }

  unregisterTabCloseListener() {
    if (this.tabCloseEventRef) {
      this.app.workspace.offref(this.tabCloseEventRef);
      this.tabCloseEventRef = null;
    }
    this.lastActiveFile = null;
  }

  async loadSettings(): Promise<void> {
    const data = (await this.loadData());
    if (data) {
      this.settings = Object.assign({}, DEFAULT_SETTINGS, data);
    }
    if (!this.settings.snapshotFolder) {
      this.settings.snapshotFolder = ".versions(SH)";
    }
    if (!this.settings.exportFolder) {
      this.settings.exportFolder = "Exported versions";
    }
    if (!this.settings.tempVersionFolder) {
      this.settings.tempVersionFolder = "Preview";
    }
    const retention = Number(this.settings.deletedHistoryRetentionDays);
    this.settings.deletedHistoryRetentionDays =
      Number.isFinite(retention) && retention >= 0 ? Math.floor(retention) : 7;
    if (data && (
      !data.snapshotFolder ||
      !data.exportFolder ||
      !data.tempVersionFolder ||
      data.deletedHistoryRetentionDays === undefined
    )) {
      await this.saveSettings();
    }
    setLanguage(this.settings.language);
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings as unknown as Record<string, unknown>);
  }

  getFileSettings(filePath: string): PerFileSettings {
    return this.settings.perFileSettings[filePath] || {};
  }

  async setFileSetting<K extends keyof PerFileSettings>(filePath: string, key: K, value: PerFileSettings[K]): Promise<void> {
    if (!this.settings.perFileSettings[filePath]) {
      this.settings.perFileSettings[filePath] = {};
    }
    this.settings.perFileSettings[filePath][key] = value;
    await this.saveSettings();
  }

  async clearFileSetting(filePath: string, key: keyof PerFileSettings): Promise<void> {
    const per = this.settings.perFileSettings[filePath];
    if (per) {
      delete per[key];
      if (Object.keys(per).length === 0) {
        delete this.settings.perFileSettings[filePath];
      }
      await this.saveSettings();
    }
  }

  async resetAllFileSettings(filePath: string): Promise<void> {
    delete this.settings.perFileSettings[filePath];
    await this.saveSettings();
  }

  getEffectiveAutosaveInterval(filePath: string): number {
    const per = this.getFileSettings(filePath);
    if (per.autosaveInterval !== undefined) return per.autosaveInterval;
    return this.settings.autosaveInterval;
  }

  getEffectiveAutosaveOnTabClose(filePath: string): boolean {
    const per = this.getFileSettings(filePath);
    if (per.autosaveOnTabClose !== undefined) return per.autosaveOnTabClose;
    return this.settings.autosaveOnTabClose;
  }

  getEffectiveMaxAutosaveVersions(filePath: string): number {
    const per = this.getFileSettings(filePath);
    if (per.maxAutosaveVersions !== undefined) return per.maxAutosaveVersions;
    return this.settings.maxAutosaveVersions;
  }

  getEffectiveGroupBy(filePath: string): GroupByMode {
    const per = this.getFileSettings(filePath);
    if (per.groupBy !== undefined) return per.groupBy;
    return this.settings.groupBy;
  }

  getActiveFile(skipTempFiles = true): TFile | null {
    const file = this.app.workspace.getActiveFile();
    if (!file) return null;
    const root = this.settings.snapshotFolder || ".versions(SH)";
    if (file.path.startsWith(root + "/")) return null;
    const tempRoot = this.settings.tempVersionFolder;
    if (tempRoot && file.path.startsWith(tempRoot + "/")) return null;
    if (skipTempFiles && [...this.tempVersionFiles.values()].includes(file.path)) return null;
    if (!this.isExtensionAllowed(file.extension)) return null;
    return file;
  }

  isExtensionAllowed(ext: string): boolean {
    const allowed = this.getAllowedExtensions();
    return allowed.has(ext.toLowerCase());
  }

  getAllowedExtensions(): Set<string> {
    const set = new Set<string>(["md"]);
    const raw = this.settings.allowedExtensions;
    if (raw) {
      const parts = raw.split(/[,;\s]+/);
      for (const part of parts) {
        const clean = part.trim().toLowerCase().replace(/^\./, "");
        if (clean) set.add(clean);
      }
    }
    return set;
  }

  refreshCommands(): void {
    for (const id of this.registeredCommandIds) {
      this.removeCommand?.(id);
    }
    this.registeredCommandIds = registerCommands(this, this.versioning);
  }

  toast(message: string) {
    new Notice(message);
  }

  async cleanupTempVersionFiles(): Promise<void> {
    const openPaths = new Set<string>();
    this.app.workspace.iterateAllLeaves((leaf) => {
      const view = leaf.view as { file?: { path: string } };
      if (view?.file?.path) openPaths.add(view.file.path);
    });
    const toDelete: string[] = [];
    for (const [key, filePath] of this.tempVersionFiles) {
      if (!openPaths.has(filePath)) {
        toDelete.push(key);
      }
    }
    const tempRoot = this.settings.tempVersionFolder;
    for (const key of toDelete) {
      const filePath = this.tempVersionFiles.get(key);
      this.tempVersionFiles.delete(key);
      if (!filePath) continue;
      try {
        if (await this.app.vault.adapter.exists(filePath)) {
          await this.app.vault.adapter.remove(filePath);
        }
      } catch { /* ignore */ }
      if (tempRoot && filePath.startsWith(tempRoot + "/")) {
        let dir = filePath.substring(0, filePath.lastIndexOf("/"));
        while (dir && dir !== tempRoot && dir.startsWith(tempRoot + "/")) {
          if (!(await this.app.vault.adapter.exists(dir))) break;
          try {
            const list = await this.app.vault.adapter.list(dir);
            if ((list.files?.length ?? 0) > 0 || (list.folders?.length ?? 0) > 0) break;
            await this.app.vault.adapter.rmdir(dir, false);
          } catch { break; }
          const next = dir.lastIndexOf("/");
          if (next < 0) break;
          dir = dir.substring(0, next);
        }
      }
    }
  }

  restoreTempVersionFiles(): void {
    const folder = this.settings.tempVersionFolder;
    if (!folder) return;
    const prefix = folder + "/";
    this.app.workspace.iterateAllLeaves((leaf) => {
      const view = leaf.view as { file?: { path: string } };
      if (view?.file?.path && view.file.path.startsWith(prefix)) {
        this.tempVersionFiles.set(view.file.path, view.file.path);
      }
    });
  }

  async ensureTempVersionFolder(tmpPath?: string): Promise<void> {
    const folder = this.settings.tempVersionFolder;
    if (!folder) return;
    const dirPath = tmpPath ? tmpPath.substring(0, tmpPath.lastIndexOf("/")) : folder;
    if (!dirPath) return;
    const parts = dirPath.replace(/\\/g, "/").split("/").filter(p => p);
    let currentPath = "";
    for (const part of parts) {
      currentPath = currentPath ? `${currentPath}/${part}` : part;
      if (!this.app.vault.getAbstractFileByPath(currentPath)) {
        try {
          await this.app.vault.createFolder(currentPath);
        } catch {
          // folder may have been created by another call
        }
      }
    }
  }

  async cleanupAllTempFiles(): Promise<void> {
    for (const [, filePath] of this.tempVersionFiles) {
      this.app.workspace.iterateAllLeaves((leaf) => {
        const view = leaf.view as { file?: { path: string } };
        if (view?.file?.path === filePath) {
          leaf.detach();
        }
      });
    }
    for (const [, filePath] of this.tempVersionFiles) {
      try {
        if (await this.app.vault.adapter.exists(filePath)) {
          await this.app.vault.adapter.remove(filePath);
        }
      } catch { /* ignore */ }
    }
    this.tempVersionFiles.clear();
  }
}