import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	type Focusable,
	fuzzyFilter,
	Input,
	type KeybindingsManager,
	truncateToWidth,
} from "@earendil-works/pi-tui";

const MAX_VISIBLE = 10;

interface ModelItem {
	ref: string; // provider/model-id
	name: string;
	search: string;
}

/** Inline fuzzy picker shown in place of the editor (below the chat). Enter returns "provider/id". */
class ModelPicker implements Component, Focusable {
	private searchInput = new Input();
	private _focused = false;
	private filtered: ModelItem[];
	private selectedIndex = 0;

	get focused(): boolean {
		return this._focused;
	}
	set focused(value: boolean) {
		this._focused = value;
		this.searchInput.focused = value;
	}

	constructor(
		private readonly items: ModelItem[],
		private readonly theme: Theme,
		private readonly keybindings: KeybindingsManager,
		private readonly tui: { requestRender(): void },
		private readonly done: (value: string | undefined) => void,
	) {
		this.filtered = items;
	}

	private applyFilter(): void {
		const query = this.searchInput.getValue().trim();
		this.filtered = query ? fuzzyFilter(this.items, query, (item) => item.search) : this.items;
		this.selectedIndex = 0;
	}

	handleInput(data: string): void {
		const kb = this.keybindings;
		const count = this.filtered.length;

		if (kb.matches(data, "tui.select.up")) {
			if (count > 0) this.selectedIndex = (this.selectedIndex - 1 + count) % count;
		} else if (kb.matches(data, "tui.select.down")) {
			if (count > 0) this.selectedIndex = (this.selectedIndex + 1) % count;
		} else if (kb.matches(data, "tui.select.confirm")) {
			this.done(this.filtered[this.selectedIndex]?.ref);
			return;
		} else if (kb.matches(data, "tui.select.cancel")) {
			this.done(undefined);
			return;
		} else {
			const before = this.searchInput.getValue();
			this.searchInput.handleInput(data);
			if (this.searchInput.getValue() !== before) this.applyFilter();
		}

		this.tui.requestRender();
	}

	render(width: number): string[] {
		const t = this.theme;
		const lines: string[] = [];

		lines.push(truncateToWidth(t.fg("dim", "type to filter · ↑/↓ move · enter paste · esc cancel"), width));
		const [inputLine = ""] = this.searchInput.render(Math.max(1, width - 2));
		lines.push(`${t.fg("accent", "> ")}${inputLine}`);

		if (this.filtered.length === 0) {
			lines.push(t.fg("muted", "  No matching models"));
			return lines;
		}

		const start = Math.max(
			0,
			Math.min(this.selectedIndex - Math.floor(MAX_VISIBLE / 2), this.filtered.length - MAX_VISIBLE),
		);
		const end = Math.min(start + MAX_VISIBLE, this.filtered.length);

		for (let i = start; i < end; i++) {
			const item = this.filtered[i];
			const selected = i === this.selectedIndex;
			const cursor = selected ? t.fg("accent", "→ ") : "  ";
			const ref = selected ? t.fg("accent", item.ref) : item.ref;
			const name = item.name ? t.fg("muted", `  ${item.name}`) : "";
			lines.push(truncateToWidth(`${cursor}${ref}${name}`, width));
		}

		if (this.filtered.length > MAX_VISIBLE) {
			lines.push(t.fg("muted", `  (${this.selectedIndex + 1}/${this.filtered.length})`));
		}

		return lines;
	}

	invalidate(): void {}
}

export default function (pi: ExtensionAPI) {
	pi.registerShortcut("ctrl+p", {
		description: "Fuzzy-search available models and paste provider/model into the editor",
		handler: async (ctx) => {
			if (ctx.mode !== "tui") return;

			const items: ModelItem[] = ctx.modelRegistry.getAvailable().map((model) => {
				const ref = `${model.provider}/${model.id}`;
				const name = model.name && model.name !== model.id ? model.name : "";
				return { ref, name, search: `${ref} ${name}` };
			});

			if (items.length === 0) {
				ctx.ui.notify("No models available. Use /login to add a provider.", "warning");
				return;
			}

			// Overlay mode leaves the editor untouched, so the cursor stays where it was.
			// Non-overlay custom UI restores the editor text on close, which moves the cursor to the end.
			const picked = await ctx.ui.custom<string | undefined>(
				(tui, theme, keybindings, done) => new ModelPicker(items, theme, keybindings, tui, done),
				{
					overlay: true,
					overlayOptions: { anchor: "bottom-left", width: "100%", maxHeight: MAX_VISIBLE + 4 },
					onHandle: (handle) => handle.focus(),
				},
			);

			if (picked) ctx.ui.pasteToEditor(picked);
		},
	});
}
