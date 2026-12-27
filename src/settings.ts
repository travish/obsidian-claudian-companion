import { App, PluginSettingTab, Setting } from "obsidian";
import type { SettingControl, SettingDefinitionItem } from "obsidian";
import type ClaudianCompanionPlugin from "./main";
import { SettingKey, settingDefinitions, settingValue, storedValue } from "./settingsDefs";
import { scalar } from "./data/json";

export { DEFAULT_SETTINGS, codexEnabled } from "./settingsDefs";
export type { CompanionSettings } from "./settingsDefs";

/**
 * The settings tab. Its settings are declared once (settingsDefs.ts): Obsidian 1.13 and later renders
 * them and finds them in settings search; `display` draws the same list on older versions.
 */
export class CompanionSettingTab extends PluginSettingTab {
	constructor(
		app: App,
		private plugin: ClaudianCompanionPlugin,
	) {
		super(app, plugin);
	}

	getSettingDefinitions(): SettingDefinitionItem<SettingKey>[] {
		return settingDefinitions(() => this.plugin.sendTestNotification());
	}

	getControlValue(key: string): unknown {
		return settingValue(this.plugin.settings, key);
	}

	async setControlValue(key: string, value: unknown): Promise<void> {
		const stored = storedValue(key, value);
		if (stored === undefined) return;
		(this.plugin.settings as unknown as Record<string, unknown>)[key] = stored;
		await this.plugin.saveSettings();
	}

	/** Obsidian before 1.13, which doesn't render declared settings: draw them here. */
	display(): void {
		const { containerEl } = this;
		containerEl.empty();
		for (const item of this.getSettingDefinitions()) this.drawItem(containerEl, item);
	}

	private drawItem(el: HTMLElement, item: SettingDefinitionItem<SettingKey>) {
		if ("type" in item) {
			if (item.type === "page") return; // none are declared
			if (item.heading) new Setting(el).setName(item.heading).setHeading();
			for (const child of item.items ?? []) this.drawItem(el, child);
			return;
		}
		const setting = new Setting(el).setName(item.name);
		if (item.desc) setting.setDesc(item.desc);
		// The group argument is for Obsidian's own renderer; this tab's render callbacks don't use it.
		if ("render" in item && item.render) item.render(setting, undefined as never);
		else if ("control" in item && item.control) this.drawControl(setting, item.control);
	}

	private drawControl(setting: Setting, c: SettingControl<SettingKey>) {
		const message = setting.descEl.createDiv({ cls: "mod-warning" });
		const save = async (value: unknown, validate?: () => string | void | Promise<string | void>) => {
			const error = (await validate?.()) || "";
			message.setText(error);
			if (!error) await this.setControlValue(c.key, value);
		};
		const value = this.getControlValue(c.key);
		const asText = scalar(value);
		switch (c.type) {
			case "toggle":
				setting.addToggle((t) => t.setValue(value === true).onChange((v) => save(v)));
				break;
			case "slider":
				setting.addSlider((s) => s.setLimits(c.min, c.max, c.step).setValue(Number(value)).onChange((v) => save(v)));
				break;
			case "textarea":
				setting.addTextArea((t) => {
					t.setPlaceholder(c.placeholder ?? "").setValue(asText).onChange((v) => save(v, c.validate && (() => c.validate!(v))));
					t.inputEl.rows = c.rows ?? 3;
					t.inputEl.setAttr("aria-label", setting.nameEl.textContent ?? "");
				});
				break;
			case "number":
				setting.addText((t) => {
					t.inputEl.type = "number";
					if (c.min !== undefined) t.inputEl.min = String(c.min);
					t.setValue(asText).onChange((v) => {
						const n = Number(v);
						return save(n, c.validate && (() => c.validate!(n)));
					});
				});
				break;
			case "dropdown":
				setting.addDropdown((d) => d.addOptions(c.options).setValue(asText).onChange((v) => save(v)));
				break;
			case "text":
			case "file":
			case "folder":
				setting.addText((t) => t.setPlaceholder(c.placeholder ?? "").setValue(asText).onChange((v) => save(v, c.validate && (() => c.validate!(v)))));
				break;
			default:
				break;
		}
	}
}
