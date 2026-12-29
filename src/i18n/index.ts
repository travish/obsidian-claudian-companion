import { MessageKey, en } from "./en";
import { es } from "./es";
import { zh } from "./zh";

/**
 * The plugin's own screens in Obsidian's language (#15). Notes it writes (recaps, plans) stay English,
 * so their headings and properties don't change with the language.
 */

/** A translation: any of the English keys, plus plural forms English doesn't need (`_few`, `_many`). */
export type Messages = Partial<Record<MessageKey, string>> & Record<string, string | undefined>;

/** Languages beyond English, by Obsidian's language code. */
export const LANGUAGES: Record<string, Messages> = { es, zh };

let current = "en";
let messages: Messages = {};

/**
 * Use a language by Obsidian's code ("es", "pt-BR", "zh-TW"…): the exact code, else its base
 * language, else English.
 */
export function setLanguage(code: string | undefined): void {
	const c = (code ?? "").trim();
	const base = c.split(/[-_]/)[0];
	current = c in LANGUAGES ? c : base in LANGUAGES ? base : "en";
	messages = LANGUAGES[current] ?? {};
}

/** The language in use. */
export function language(): string {
	return current;
}

type Vars = Record<string, string | number>;

function fill(text: string, vars?: Vars): string {
	if (!vars) return text;
	return text.replace(/\{(\w+)\}/g, (m, name: string) => (name in vars ? String(vars[name]) : m));
}

/** A string in the current language, with `{name}` filled in from `vars`. */
export function t(key: MessageKey, vars?: Vars): string {
	return fill(messages[key] ?? en[key], vars);
}

/** Keys that have plural forms: `<base>_one` and `<base>_other`. */
type PluralBase = MessageKey extends infer K ? (K extends `${infer B}_other` ? B : never) : never;

/** A count, in the plural form the current language uses for it; `{n}` is the count. */
export function tn(base: PluralBase, n: number, vars?: Vars): string {
	let form: string;
	try {
		form = new Intl.PluralRules(current).select(n);
	} catch {
		form = n === 1 ? "one" : "other";
	}
	const all = { n, ...vars };
	const own = messages[`${base}_${form}`] ?? messages[`${base}_other`];
	if (own) return fill(own, all);
	const english = new Intl.PluralRules("en").select(n) === "one" ? `${base}_one` : `${base}_other`;
	return fill(en[english as MessageKey] ?? en[`${base}_other` as MessageKey], all);
}
