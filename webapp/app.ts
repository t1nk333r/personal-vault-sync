// The setup page: a form over the shared settings schema that produces a setup link + QR code.
// Bundled and inlined into dist/setup.html by scripts/build.ts.

import {
	BACKEND_FIELDS,
	BACKEND_LABELS,
	BackendKind,
	clampOption,
	enteredValue,
	mergeSettings,
	NumberOption,
	S3_PRESETS,
	SYNC_OPTION_KEYS,
	SYNC_OPTION_LABELS,
	SYNC_OPTION_MAX,
	validateBackend,
} from "../src/config";
import { parseDotEnv, settingsFromEnv, settingsToEnv } from "../src/env";
import { excludeWarning } from "../src/filter";
import { drawQr } from "../src/qr";
import { describeSetup, encodeSetupUri, pickForExport, sanitize, SetupConfig } from "../src/setup-uri";
import { errorMessage } from "../src/util";

/** "owner/repo" of the plugin on GitHub, from package.json (scripts/build.ts). */
declare const __PLUGIN_REPO__: string;

const settings = mergeSettings();
let current: { link: string; env: string } | null = null;
/** Counts form edits, so a code made from values changed while it was encrypted is never shown. */
let generation = 0;

function $<T extends HTMLElement>(id: string): T {
	const node = document.getElementById(id);
	if (!node) throw new Error(`#${id} is missing`);
	return node as T;
}

function el<K extends keyof HTMLElementTagNameMap>(
	tag: K,
	props: Partial<HTMLElementTagNameMap[K]> = {},
	...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
	const node = Object.assign(document.createElement(tag), props);
	node.append(...children);
	return node;
}

function hint(text: string): HTMLElement {
	return el("p", { className: "hint", textContent: text });
}

/** A password input with a show/hide button. */
function secretInput(input: HTMLInputElement): HTMLElement {
	const button = el("button", { type: "button", textContent: "Show" });
	button.addEventListener("click", () => {
		input.type = input.type === "password" ? "text" : "password";
		button.textContent = input.type === "password" ? "Show" : "Hide";
	});
	return el("div", { className: "secret" }, input, button);
}

function renderBackend(): void {
	const kind = settings.backend;
	$("preset-row").hidden = kind !== "s3";
	const group = settings[kind] as unknown as Record<string, string | boolean>;
	const rows = BACKEND_FIELDS[kind].map((field) => {
		const id = `field-${kind}-${field.key}`;
		const row = el("div", { className: "row" });
		if (field.toggle) {
			const box = el("input", { type: "checkbox", id, checked: group[field.key] as boolean });
			box.addEventListener("change", () => {
				group[field.key] = box.checked;
				invalidate();
			});
			row.append(el("label", { className: "check", htmlFor: id }, box, field.label));
		} else {
			const input = el("input", {
				type: field.secret ? "password" : "text",
				id,
				value: group[field.key] as string,
				placeholder: field.placeholder ?? "",
				spellcheck: false,
				autocapitalize: "off",
			});
			input.addEventListener("input", () => {
				group[field.key] = enteredValue(field, input.value);
				invalidate();
			});
			row.append(el("label", { className: "title", htmlFor: id, textContent: field.label }), field.secret ? secretInput(input) : input);
		}
		if (field.desc) row.append(hint(field.desc));
		return row;
	});
	$("fields").replaceChildren(...rows);
}

function renderOptions(): void {
	const rows = SYNC_OPTION_KEYS.map((key) => {
		const [label, help] = SYNC_OPTION_LABELS[key];
		const id = `option-${key}`;
		const value = settings[key];
		const row = el("div", { className: "row" });
		if (typeof value === "boolean") {
			const box = el("input", { type: "checkbox", id, checked: value });
			box.addEventListener("change", () => {
				(settings[key] as boolean) = box.checked;
				invalidate();
			});
			row.append(el("label", { className: "check", htmlFor: id }, box, label));
		} else if (typeof value === "number") {
			const max = SYNC_OPTION_MAX[key as NumberOption];
			// Required, so a cleared field stops Make instead of quietly keeping the old value.
			const input = el("input", { type: "number", id, min: "0", required: true, value: String(value) });
			if (Number.isFinite(max)) input.max = String(max);
			input.addEventListener("input", () => {
				const n = input.value.trim() === "" ? null : clampOption(key as NumberOption, Number(input.value));
				if (n !== null) (settings[key] as number) = n;
				// The browser refuses negative, fractional and too large numbers itself, but takes 1e999.
				input.setCustomValidity(n === null && input.value.trim() !== "" ? "Enter a number of 0 or more." : "");
				invalidate();
			});
			// The options start folded away, where the browser could not point at the field.
			input.addEventListener("invalid", () => {
				const folded = input.closest("details");
				if (folded) folded.open = true;
			});
			row.append(el("label", { className: "title", htmlFor: id, textContent: label }), input);
		} else {
			const area = el("textarea", { id, rows: 3, value, spellcheck: false });
			const warning = el("p", { className: "hint warn", textContent: excludeWarning(value) });
			area.addEventListener("input", () => {
				(settings[key] as string) = area.value;
				warning.textContent = excludeWarning(area.value);
				invalidate();
			});
			row.append(el("label", { className: "title", htmlFor: id, textContent: label }), area, warning);
		}
		if (help) row.append(hint(help));
		return row;
	});
	$("options").replaceChildren(...rows);
}

function renderAll(): void {
	($("backend") as HTMLSelectElement).value = settings.backend;
	renderBackend();
	renderOptions();
	invalidate();
}

/** The code on screen no longer matches the form; making it again is explicit because encrypting is slow. */
function invalidate(): void {
	generation++;
	current = null;
	$("result").hidden = true;
}

async function makeCode(): Promise<void> {
	const button = $<HTMLButtonElement>("make");
	const passphrase = $<HTMLInputElement>("passphrase").value;
	const config: SetupConfig = pickForExport(settings);
	const made = generation;
	button.disabled = true;
	button.textContent = passphrase ? "Encrypting…" : "Making…";
	try {
		// The plugin runs every link through this; refuse here what it would refuse there.
		sanitize(JSON.parse(JSON.stringify(config)));
		const link = await encodeSetupUri(config, passphrase || undefined);
		if (made !== generation) return;
		let fits = true;
		try {
			drawQr($<HTMLCanvasElement>("qr"), link, 360);
		} catch {
			fits = false;
		}
		$("qr-wrap").hidden = !fits;
		$("qr-too-long").hidden = fits;
		current = { link, env: settingsToEnv(config) };
		const problem = validateBackend(settings);
		$("problem").hidden = !problem;
		$("problem").textContent = problem ? `Not complete yet: ${problem}. You can still use the code and finish on the phone.` : "";
		$("summary").replaceChildren(...describeSetup(config).map((line) => el("li", { textContent: line })));
		if (passphrase) $("summary").append(el("li", { textContent: "Protected with a passphrase" }));
		$<HTMLTextAreaElement>("link").value = link;
		$<HTMLAnchorElement>("open-link").href = link;
		$("result").hidden = false;
		$("result").scrollIntoView({ behavior: "smooth", block: "start" });
	} catch (e) {
		alert(errorMessage(e));
	} finally {
		button.disabled = false;
		button.textContent = "Make setup code";
	}
}

/** Copies `text`; if the browser refuses, says so and selects `fallback` (if any) for copying by hand. */
async function copy(text: string, button: HTMLButtonElement, fallback?: HTMLTextAreaElement): Promise<void> {
	let copied = true;
	try {
		await navigator.clipboard.writeText(text);
	} catch {
		// file:// pages in some browsers have no async clipboard.
		const area = el("textarea", { value: text });
		document.body.append(area);
		area.select();
		try {
			copied = document.execCommand("copy");
		} catch {
			copied = false;
		}
		area.remove();
	}
	if (!copied && fallback) {
		fallback.focus();
		fallback.select();
	}
	const label = (button.dataset.label ??= button.textContent ?? "");
	button.textContent = copied ? "Copied" : fallback ? "Not copied: it is selected above, copy it from there" : "Not copied: use Download .env";
	setTimeout(() => (button.textContent = label), copied ? 1500 : 5000);
}

function setup(): void {
	const backend = $<HTMLSelectElement>("backend");
	for (const [kind, label] of Object.entries(BACKEND_LABELS)) backend.append(el("option", { value: kind, textContent: label }));
	backend.addEventListener("change", () => {
		settings.backend = backend.value as BackendKind;
		renderBackend();
		invalidate();
	});

	const preset = $<HTMLSelectElement>("preset");
	preset.append(el("option", { value: "", textContent: "Choose…" }));
	for (const [id, p] of Object.entries(S3_PRESETS)) preset.append(el("option", { value: id, textContent: p.label }));
	preset.addEventListener("change", () => {
		const p = S3_PRESETS[preset.value];
		if (!p) return;
		Object.assign(settings.s3, { endpoint: p.endpoint, region: p.region, pathStyle: p.pathStyle });
		$("preset-note").textContent = p.note;
		renderBackend();
		invalidate();
	});

	const envFile = $<HTMLInputElement>("envfile");
	envFile.addEventListener("change", async () => {
		const file = envFile.files?.[0];
		if (!file) return;
		const problems: string[] = [];
		const parsed = settingsFromEnv(parseDotEnv(await file.text(), problems));
		const loaded = parsed.settings;
		const warnings = [...problems, ...parsed.warnings];
		Object.assign(settings, mergeSettings(settings, loaded));
		renderAll();
		const messages = $("env-messages");
		messages.textContent = warnings.length ? warnings.join(" · ") : `Filled in from ${file.name}.`;
		messages.classList.toggle("warn", warnings.length > 0);
		envFile.value = "";
	});

	const passphrase = $<HTMLInputElement>("passphrase");
	passphrase.addEventListener("input", invalidate);
	$("show-passphrase").addEventListener("click", (e) => {
		passphrase.type = passphrase.type === "password" ? "text" : "password";
		(e.target as HTMLButtonElement).textContent = passphrase.type === "password" ? "Show" : "Hide";
	});

	$("form").addEventListener("submit", (e) => {
		e.preventDefault();
		void makeCode();
	});
	$("copy-link").addEventListener("click", (e) => current && void copy(current.link, e.target as HTMLButtonElement, $("link")));
	$("copy-env").addEventListener("click", (e) => current && void copy(current.env, e.target as HTMLButtonElement));
	$("download-env").addEventListener("click", () => {
		if (!current) return;
		const url = URL.createObjectURL(new Blob([current.env], { type: "text/plain" }));
		// Browsers refuse or rename files starting with a dot; rename it to .env after saving.
		el("a", { href: url, download: "vault-sync.env" }).click();
		setTimeout(() => URL.revokeObjectURL(url), 1000);
	});

	// Existing vaults get the plugin from its GitHub releases through BRAT. The codes are for scanning
	// with a phone when this page is open on a computer.
	const addPlugin = `obsidian://brat?plugin=${__PLUGIN_REPO__}`;
	$<HTMLAnchorElement>("brat-add").href = addPlugin;
	$<HTMLAnchorElement>("repo-link").href = `https://github.com/${__PLUGIN_REPO__}/releases`;
	drawQr($<HTMLCanvasElement>("qr-brat"), $<HTMLAnchorElement>("brat-get").getAttribute("href") ?? "", 160);
	drawQr($<HTMLCanvasElement>("qr-plugin"), addPlugin, 160);

	// scripts/publish-site.ts and the GitHub Pages workflow put Vault.zip next to this page; a copy opened from disk has none beside it.
	if (location.protocol === "https:" || location.protocol === "http:") {
		$("vault-local").hidden = true;
		$("vault-online").hidden = false;
	}

	if (!globalThis.crypto?.subtle) {
		passphrase.disabled = true;
		passphrase.placeholder = "Needs a secure page (https:// or file://)";
		$("no-passphrase").hidden = false;
	}
	renderAll();
}

setup();
