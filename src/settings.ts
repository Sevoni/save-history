import { PluginSettingTab, Setting, TextComponent, type SettingDefinitionItem } from "obsidian";
import { VIEW_TYPE_SAVE_HISTORY, SaveHistoryView, DeletedHistoriesModal } from "./ui";
import { translate, setLanguage, type Language } from "./locale";
import { renameSnapshotFolder, renameExportFolder, renameTempVersionFolder, flushDeletedHistoryIndex, resetDeletedHistoryCache, cleanupDeletedHistories, getDeletedHistoryRetentionDays } from "./storage";
import type { SaveHistoryPlugin, GroupByMode } from "./main";

type PluginWithSettings = SaveHistoryPlugin;

export class SaveHistorySettingTab extends PluginSettingTab {
	plugin: PluginWithSettings;

	constructor(app: SaveHistoryPlugin["app"], plugin: SaveHistoryPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	// Obsidian 1.13+ renders from these definitions; display() remains the <1.13 fallback.
	getSettingDefinitions(): SettingDefinitionItem[] {
		return [
			{
				type: "group",
				heading: translate("settingsTitle"),
				cls: "sh-settings-container",
				items: [
					{
						name: translate("language"),
						desc: translate("languageDesc"),
						render: (setting) => this.renderLanguage(setting),
					},
					{
						name: translate("groupVersionsBy"),
						desc: translate("groupVersionsDesc"),
						render: (setting) => this.renderGroupBy(setting),
					},
					{
						name: translate("snapshotFolder"),
						desc: translate("snapshotFolderDesc"),
						render: (setting) => this.renderSnapshotFolder(setting),
					},
					{
						name: translate("tempVersionFolder"),
						desc: translate("tempVersionFolderDesc"),
						render: (setting) => this.renderTempVersionFolder(setting),
					},
					{
						name: translate("exportFolder"),
						desc: translate("exportFolderDesc"),
						render: (setting) => this.renderExportFolder(setting),
					},
					{
						name: translate("autosaveInterval"),
						desc: translate("autosaveIntervalDesc"),
						render: (setting) => this.renderAutosaveInterval(setting),
					},
					{
						name: translate("autosaveOnTabClose"),
						desc: translate("autosaveOnTabCloseDesc"),
						render: (setting) => this.renderAutosaveOnTabClose(setting),
					},
					{
						name: translate("maxAutosaveVersions"),
						desc: translate("maxAutosaveVersionsDesc"),
						render: (setting) => this.renderMaxAutosaveVersions(setting),
					},
					{
						name: translate("deletedHistoryRetention"),
						desc: translate("deletedHistoryRetentionDesc"),
						render: (setting) => this.renderDeletedHistoryRetention(setting),
					},
					{
						name: translate("deletedHistories"),
						desc: translate("deletedHistoriesDesc"),
						render: (setting) => this.renderDeletedHistories(setting),
					},
					{
						name: translate("allowedExtensions"),
						desc: translate("allowedExtensionsDesc"),
						render: (setting) => this.renderAllowedExtensions(setting),
					},
					{
						name: translate("previewMode"),
						desc: translate("previewModeDesc"),
						render: (setting) => this.renderPreviewMode(setting),
					},
				],
			},
		];
	}

	display(): void {
		this.containerEl.empty();
		this.containerEl.addClass("sh-settings-container");

		new Setting(this.containerEl).setName(translate("settingsTitle")).setHeading();

		this.addSetting(translate("language"), translate("languageDesc"), (setting) => this.renderLanguage(setting));
		this.addSetting(translate("groupVersionsBy"), translate("groupVersionsDesc"), (setting) => this.renderGroupBy(setting));
		this.addSetting(translate("snapshotFolder"), translate("snapshotFolderDesc"), (setting) => this.renderSnapshotFolder(setting));
		this.addSetting(translate("tempVersionFolder"), translate("tempVersionFolderDesc"), (setting) => this.renderTempVersionFolder(setting));
		this.addSetting(translate("exportFolder"), translate("exportFolderDesc"), (setting) => this.renderExportFolder(setting));
		this.addSetting(translate("autosaveInterval"), translate("autosaveIntervalDesc"), (setting) => this.renderAutosaveInterval(setting));
		this.addSetting(translate("autosaveOnTabClose"), translate("autosaveOnTabCloseDesc"), (setting) => this.renderAutosaveOnTabClose(setting));
		this.addSetting(translate("maxAutosaveVersions"), translate("maxAutosaveVersionsDesc"), (setting) => this.renderMaxAutosaveVersions(setting));
		this.addSetting(translate("deletedHistoryRetention"), translate("deletedHistoryRetentionDesc"), (setting) => this.renderDeletedHistoryRetention(setting));
		this.addSetting(translate("deletedHistories"), translate("deletedHistoriesDesc"), (setting) => this.renderDeletedHistories(setting));
		this.addSetting(translate("allowedExtensions"), translate("allowedExtensionsDesc"), (setting) => this.renderAllowedExtensions(setting));
		this.addSetting(translate("previewMode"), translate("previewModeDesc"), (setting) => this.renderPreviewMode(setting));
	}

	private addSetting(name: string, desc: string, render: (setting: Setting) => void): void {
		const setting = new Setting(this.containerEl).setName(name).setDesc(desc);
		render(setting);
	}

	private renderLanguage(setting: Setting): void {
		setting.addDropdown((dropdown) => {
			dropdown.addOption("system", translate("langSystem"));
			dropdown.addOption("en", "English");
			dropdown.addOption("ru", "\u0420\u0443\u0441\u0441\u043a\u0438\u0439");
			dropdown.addOption("es", "Espa\u00f1ol");
			dropdown.setValue(this.plugin.settings.language);
			dropdown.onChange((val) => {
				void (async () => {
					const lang = val as Language;
					this.plugin.settings.language = lang;
					setLanguage(lang);
					await this.plugin.saveSettings();
					this.plugin.refreshCommands();
					if (this.update) {
						this.update();
					} else {
						this.display();
					}
					this.refreshSidebarViews();
				})();
			});
		});
	}

	private renderGroupBy(setting: Setting): void {
		setting.addDropdown((dropdown) => {
			dropdown.addOption("none", translate("groupNone"));
			dropdown.addOption("day", translate("groupDay"));
			dropdown.addOption("week", translate("groupWeek"));
			dropdown.addOption("month", translate("groupMonth"));
			dropdown.addOption("year", translate("groupYear"));
			dropdown.setValue(this.plugin.settings.groupBy);
			dropdown.onChange((val) => {
				void (async () => {
					this.plugin.settings.groupBy = val as GroupByMode;
					await this.plugin.saveSettings();
					this.refreshSidebarViews();
				})();
			});
		});
	}

	private renderSnapshotFolder(setting: Setting): void {
		let snapshotText: TextComponent;
		setting.addText((text) => {
			snapshotText = text;
			text.setValue(this.plugin.settings.snapshotFolder);
			text.inputEl.addClass("sh-settings-input");
		});
		setting.addButton((btn) => {
			btn.setButtonText(translate("save"));
			btn.onClick(() => {
				void (async () => {
					const newName = snapshotText.getValue().trim();
					if (!newName) return;
					if (newName === this.plugin.settings.snapshotFolder) return;

					if (
						/[<>:"|?*]/.test(newName) ||
						newName.startsWith("/") ||
						newName.endsWith("/") ||
						newName.includes("..")
					) {
						this.plugin.toast(translate("snapshotFolderRenameFailed"));
						return;
					}

					const oldName = this.plugin.settings.snapshotFolder;
					await flushDeletedHistoryIndex(this.plugin);
					const success = await renameSnapshotFolder(
						this.plugin.app.vault.adapter,
						oldName,
						newName
					);
					if (success) {
						this.plugin.settings.snapshotFolder = newName;
						resetDeletedHistoryCache();
						await this.plugin.saveSettings();
						this.plugin.toast(translate("snapshotFolderRenamed"));
						this.refreshSidebarViews();
					} else {
						this.plugin.toast(translate("snapshotFolderRenameFailed"));
					}
				})();
			});
		});
	}

	private renderTempVersionFolder(setting: Setting): void {
		let tempText: TextComponent;
		setting.addText((text) => {
			tempText = text;
			text.setValue(this.plugin.settings.tempVersionFolder);
			text.inputEl.addClass("sh-settings-input");
		});
		setting.addButton((btn) => {
			btn.setButtonText(translate("save"));
			btn.onClick(() => {
				void (async () => {
					const newPath = tempText.getValue().trim();
					if (newPath === this.plugin.settings.tempVersionFolder) return;

					if (newPath) {
						if (
							newPath.startsWith(".") ||
							/[<>:"|?*]/.test(newPath) ||
							newPath.startsWith("/") ||
							newPath.endsWith("/") ||
							newPath.includes("..")
						) {
							this.plugin.toast(translate("tempVersionFolderRenameFailed"));
							return;
						}
					}

					const oldPath = this.plugin.settings.tempVersionFolder;
					const success = await renameTempVersionFolder(
						this.plugin.app.vault.adapter,
						oldPath,
						newPath
					);
					if (success) {
						this.plugin.settings.tempVersionFolder = newPath;
						await this.plugin.saveSettings();
						this.plugin.toast(translate("tempVersionFolderRenamed"));
					} else {
						this.plugin.toast(translate("tempVersionFolderRenameFailed"));
					}
				})();
			});
		});
	}

	private renderExportFolder(setting: Setting): void {
		let exportText: TextComponent;
		setting.addText((text) => {
			exportText = text;
			text.setValue(this.plugin.settings.exportFolder);
			text.inputEl.addClass("sh-settings-input");
		});
		setting.addButton((btn) => {
			btn.setButtonText(translate("save"));
			btn.onClick(() => {
				void (async () => {
					const newName = exportText.getValue().trim();
					if (!newName) return;
					if (newName === this.plugin.settings.exportFolder) return;

					if (
						/[<>:"|?*]/.test(newName) ||
						newName.startsWith("/") ||
						newName.endsWith("/") ||
						newName.includes("..")
					) {
						this.plugin.toast(translate("exportFolderRenameFailed"));
						return;
					}

					const oldName = this.plugin.settings.exportFolder;
					const success = await renameExportFolder(
						this.plugin.app.vault.adapter,
						oldName,
						newName
					);
					if (success) {
						this.plugin.settings.exportFolder = newName;
						await this.plugin.saveSettings();
						this.plugin.toast(translate("exportFolderRenamed"));
					} else {
						this.plugin.toast(translate("exportFolderRenameFailed"));
					}
				})();
			});
		});
	}

	private renderAutosaveInterval(setting: Setting): void {
		setting.addText((text) => {
			text.setValue(String(this.plugin.settings.autosaveInterval));
			text.inputEl.type = "number";
			text.inputEl.min = "0";
			text.inputEl.classList.add("sh-settings-input-num");
			text.onChange((val) => {
				void (async () => {
					const num = Math.max(0, Math.floor(Number(val) || 0));
					text.setValue(String(num));
					this.plugin.settings.autosaveInterval = num;
					await this.plugin.saveSettings();
					this.plugin.autosaveManager?.restart();
				})();
			});
		});
	}

	private renderAutosaveOnTabClose(setting: Setting): void {
		setting.addToggle((toggle) => {
			toggle.setValue(this.plugin.settings.autosaveOnTabClose);
			toggle.onChange((val) => {
				void (async () => {
					this.plugin.settings.autosaveOnTabClose = val;
					await this.plugin.saveSettings();
					if (val) {
						this.plugin.registerTabCloseListener();
					} else {
						this.plugin.unregisterTabCloseListener();
					}
				})();
			});
		});
	}

	private renderMaxAutosaveVersions(setting: Setting): void {
		setting.addText((text) => {
			text.setValue(String(this.plugin.settings.maxAutosaveVersions));
			text.inputEl.type = "number";
			text.inputEl.min = "0";
			text.inputEl.classList.add("sh-settings-input-num");
			text.onChange((val) => {
				void (async () => {
					const num = Math.max(0, Math.floor(Number(val) || 0));
					text.setValue(String(num));
					this.plugin.settings.maxAutosaveVersions = num;
					await this.plugin.saveSettings();
				})();
			});
		});
	}

	private renderDeletedHistoryRetention(setting: Setting): void {
		setting.addText((text) => {
			text.setValue(String(getDeletedHistoryRetentionDays(this.plugin)));
			text.inputEl.type = "number";
			text.inputEl.min = "0";
			text.inputEl.classList.add("sh-settings-input-num");
			text.onChange((val) => {
				void (async () => {
					const num = Math.max(0, Math.floor(Number(val) || 0));
					text.setValue(String(num));
					this.plugin.settings.deletedHistoryRetentionDays = num;
					await this.plugin.saveSettings();
				})();
			});
			text.inputEl.addEventListener("blur", () => {
				void cleanupDeletedHistories(this.plugin).catch(() => {});
			});
		});
	}

	private renderDeletedHistories(setting: Setting): void {
		setting.addButton((btn) => {
			btn.setButtonText(translate("manageDeletedHistories"));
			btn.onClick(() => {
				new DeletedHistoriesModal(this.plugin.app, this.plugin).open();
			});
		});
	}

	private renderAllowedExtensions(setting: Setting): void {
		setting.addText((text) => {
			text.setValue(this.plugin.settings.allowedExtensions);
			text.setPlaceholder("md");
			text.inputEl.classList.add("sh-settings-input-text");
			text.onChange((val) => {
				void (async () => {
					this.plugin.settings.allowedExtensions = val.trim();
					await this.plugin.saveSettings();
				})();
			});
		});
	}

	private renderPreviewMode(setting: Setting): void {
		setting.addDropdown((dropdown) => {
			dropdown.addOption("modal", translate("previewModeModal"));
			dropdown.addOption("tab", translate("previewModeTab"));
			dropdown.setValue(this.plugin.settings.previewMode);
			dropdown.onChange((val) => {
				void (async () => {
					this.plugin.settings.previewMode = val as "modal" | "tab";
					await this.plugin.saveSettings();
					if (val === "modal") {
						await this.plugin.cleanupAllTempFiles();
					}
				})();
			});
		});
	}

	private refreshSidebarViews() {
		const leaves =
			this.plugin.app.workspace.getLeavesOfType(VIEW_TYPE_SAVE_HISTORY);
		for (const leaf of leaves) {
			if (leaf.view instanceof SaveHistoryView) {
				leaf.view.refresh();
			}
		}
	}
}
