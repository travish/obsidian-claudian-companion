import { stripAnsi } from "./taskOutput";
import { t, tn } from "../i18n";

/** Pass/fail counts found in a test runner's output. */
export interface TestSummary {
	runner: string;
	passed: number;
	failed: number;
	skipped: number;
	/** What is counted: tests, or packages for `go test` without `-v`. */
	unit: "tests" | "packages";
	/** vitest test files or jest suites that failed (e.g. on import), which no test count shows. */
	failedFiles?: number;
}

function lastMatch(re: RegExp, text: string): RegExpExecArray | undefined {
	let last: RegExpExecArray | undefined;
	for (const m of text.matchAll(re)) last = m;
	return last;
}

function count(list: string, words: RegExp): number {
	let n = 0;
	for (const m of list.matchAll(words)) n += Number(m[1]);
	return n;
}

type Parser = (text: string) => TestSummary | undefined;

// vitest: " Tests  2 failed | 110 passed | 1 skipped (113)". The last run wins (watch mode reruns).
const vitest: Parser = (text) => {
	const m = lastMatch(/^\s*Tests\s+((?:\d+ [a-z]+(?: \| )?)+)\s*\(\d+\)\s*$/gm, text);
	if (!m) return undefined;
	// The "Test Files" line comes just before its "Tests" line.
	const files = lastMatch(/^\s*Test Files\s+((?:\d+ [a-z]+(?: \| )?)+)\s*\(\d+\)\s*$/gm, text.slice(0, m.index));
	return {
		runner: "vitest",
		passed: count(m[1], /(\d+) passed/g),
		failed: count(m[1], /(\d+) failed/g),
		skipped: count(m[1], /(\d+) (?:skipped|todo)/g),
		unit: "tests",
		failedFiles: (files && count(files[1], /(\d+) failed/g)) || undefined,
	};
};

// jest: "Tests:       1 failed, 2 skipped, 10 passed, 13 total".
const jest: Parser = (text) => {
	const m = lastMatch(/^Tests:\s+(.*\d+ total)\s*$/gm, text);
	if (!m) return undefined;
	// "Test Suites: 1 failed, 2 passed, 3 total" comes just before; a suite that fails to load has no tests.
	const suites = lastMatch(/^Test Suites:\s+(.*\d+ total)\s*$/gm, text.slice(0, m.index));
	return {
		runner: "jest",
		passed: count(m[1], /(\d+) passed/g),
		failed: count(m[1], /(\d+) failed/g),
		skipped: count(m[1], /(\d+) (?:skipped|todo|pending)/g),
		unit: "tests",
		failedFiles: (suites && count(suites[1], /(\d+) failed/g)) || undefined,
	};
};

// pytest: "==== 3 failed, 10 passed, 1 skipped in 0.12s ====", or undecorated with -q: "3 passed in 0.12s".
const pytest: Parser = (text) => {
	const m = lastMatch(/^(?:=+ )?(\d+ [a-z]+(?:, \d+ [a-z]+)*) in [\d.]+s(?: \([^)]*\))?(?: =+)?\s*$/gm, text);
	if (!m) return undefined;
	return {
		runner: "pytest",
		passed: count(m[1], /(\d+) (?:passed|xpassed)/g),
		failed: count(m[1], /(\d+) (?:failed|errors?)/g),
		skipped: count(m[1], /(\d+) (?:skipped|xfailed|deselected)/g),
		unit: "tests",
	};
};

// cargo test: one "test result: ok. 10 passed; 0 failed; 1 ignored; …" per test binary, each after a
// "Running <binary>" (or "Doc-tests <crate>") line. A rerun replaces the same binary's result.
const cargo: Parser = (text) => {
	const results = new Map<string, number[]>();
	let label = "";
	let unnamed = 0;
	for (const line of text.split("\n")) {
		const head = /^\s*(?:Running|Doc-tests)\s+(.+?)\s*$/.exec(line);
		if (head) {
			label = head[1];
			continue;
		}
		const m = /^test result: (?:ok|FAILED)\. (\d+) passed; (\d+) failed; (\d+) ignored/.exec(line);
		if (!m) continue;
		results.set(label || `#${unnamed++}`, [Number(m[1]), Number(m[2]), Number(m[3])]);
		label = "";
	}
	if (!results.size) return undefined;
	const sum = (i: number) => [...results.values()].reduce((n, r) => n + r[i], 0);
	return { runner: "cargo", passed: sum(0), failed: sum(1), skipped: sum(2), unit: "tests" };
};

// go test: one "ok"/"FAIL" line per package; with -v ("=== RUN" lines) also "--- PASS: TestX" per test,
// printed before its package's line. A rerun replaces the same package's results. Tests are counted
// only with -v (without it only failing tests are listed); a package that failed with no failing
// test (e.g. a build failure) makes the summary count packages, so the failure isn't hidden.
const goTest: Parser = (text) => {
	const pkgs = new Map<string, "ok" | "FAIL">();
	const tests = new Map<string, Map<string, string>>();
	let pending = new Map<string, string>();
	for (const line of text.split("\n")) {
		const t = /^--- (PASS|FAIL|SKIP): (\S+)/.exec(line);
		if (t) {
			pending.set(t[2], t[1]);
			continue;
		}
		const p = /^(ok|FAIL)[ \t]+(\S+)[ \t]+(?:[\d.]+s|\(cached\)|\[[^\]]+\])/.exec(line);
		if (p) {
			pkgs.set(p[2], p[1] as "ok" | "FAIL");
			tests.set(p[2], pending);
			pending = new Map();
		}
	}
	if (pending.size) tests.set("", pending); // a package still running
	const verbose = /^=== RUN /m.test(text);
	const all = [...tests.values()].flatMap((m) => [...m.values()]);
	const n = (s: string) => all.filter((x) => x === s).length;
	const silentFailure = [...pkgs].some(([pkg, r]) => r === "FAIL" && ![...(tests.get(pkg)?.values() ?? [])].includes("FAIL"));
	if (verbose && all.length && !silentFailure) {
		return { runner: "go test", passed: n("PASS"), failed: n("FAIL"), skipped: n("SKIP"), unit: "tests" };
	}
	if (!pkgs.size) return undefined;
	const results = [...pkgs.values()];
	return {
		runner: "go test",
		passed: results.filter((r) => r === "ok").length,
		failed: results.filter((r) => r === "FAIL").length,
		skipped: 0,
		unit: "packages",
	};
};

// mocha: "  10 passing (12ms)", "  2 failing", "  1 pending".
const mocha: Parser = (text) => {
	const passing = lastMatch(/^\s*(\d+) passing\b/gm, text);
	if (!passing) return undefined;
	// Failing and pending totals follow the passing line: look only after the latest one.
	const after = text.slice(passing.index + passing[0].length);
	const failing = /^\s*(\d+) failing\s*$/m.exec(after);
	const pending = /^\s*(\d+) pending\s*$/m.exec(after);
	return {
		runner: "mocha",
		passed: Number(passing[1]),
		failed: failing ? Number(failing[1]) : 0,
		skipped: pending ? Number(pending[1]) : 0,
		unit: "tests",
	};
};

const PARSERS: Parser[] = [vitest, jest, pytest, cargo, goTest, mocha];

/** Find a test run's pass/fail counts in command output, if it came from a known runner. */
export function testSummary(output: string | undefined): TestSummary | undefined {
	if (!output) return undefined;
	const text = stripAnsi(output).replace(/\r\n?/g, "\n");
	for (const parse of PARSERS) {
		const s = parse(text);
		if (s) return s;
	}
	return undefined;
}

/** Whether the run failed: a failing test, or a test file or suite that failed outright. */
export function testsFailed(s: TestSummary): boolean {
	return s.failed > 0 || (s.failedFiles ?? 0) > 0;
}

/** "2 failed · 110 passed · 1 skipped" (failures first, zero counts left out). */
export function testSummaryText(s: TestSummary): string {
	const parts: string[] = [];
	if (s.failedFiles) parts.push(tn(s.runner === "jest" ? "tests.failedSuites" : "tests.failedFiles", s.failedFiles));
	if (s.failed) parts.push(t("tests.failed", { n: s.failed }));
	parts.push(t("tests.passed", { n: s.passed }));
	if (s.skipped) parts.push(t("tests.skipped", { n: s.skipped }));
	return `${s.runner}: ${parts.join(" · ")}${s.unit === "packages" ? t("tests.packages") : ""}`;
}
