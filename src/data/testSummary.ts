import { stripAnsi } from "./taskOutput";

/** Pass/fail counts found in a test runner's output. */
export interface TestSummary {
	runner: string;
	passed: number;
	failed: number;
	skipped: number;
	/** What is counted: tests, or packages for `go test` without `-v`. */
	unit: "tests" | "packages";
}

function lastMatch(re: RegExp, text: string): RegExpExecArray | undefined {
	let last: RegExpExecArray | undefined;
	for (const m of text.matchAll(re)) last = m as RegExpExecArray;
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
	return {
		runner: "vitest",
		passed: count(m[1], /(\d+) passed/g),
		failed: count(m[1], /(\d+) failed/g),
		skipped: count(m[1], /(\d+) (?:skipped|todo)/g),
		unit: "tests",
	};
};

// jest: "Tests:       1 failed, 2 skipped, 10 passed, 13 total".
const jest: Parser = (text) => {
	const m = lastMatch(/^Tests:\s+(.*\d+ total)\s*$/gm, text);
	if (!m) return undefined;
	return {
		runner: "jest",
		passed: count(m[1], /(\d+) passed/g),
		failed: count(m[1], /(\d+) failed/g),
		skipped: count(m[1], /(\d+) (?:skipped|todo|pending)/g),
		unit: "tests",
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

// cargo test: one "test result: ok. 10 passed; 0 failed; 1 ignored; …" per test binary.
const cargo: Parser = (text) => {
	const all = [...text.matchAll(/^test result: (?:ok|FAILED)\. (\d+) passed; (\d+) failed; (\d+) ignored/gm)];
	if (!all.length) return undefined;
	const sum = (i: number) => all.reduce((n, m) => n + Number(m[i]), 0);
	return { runner: "cargo", passed: sum(1), failed: sum(2), skipped: sum(3), unit: "tests" };
};

// go test: "--- PASS: TestX" lines with -v (top level only), else one "ok"/"FAIL" line per package.
// A package that fails without a failing test (a build failure) counts by package, so it isn't hidden.
const goTest: Parser = (text) => {
	const tests = [...text.matchAll(/^--- (PASS|FAIL|SKIP): /gm)];
	const pkgs = [...text.matchAll(/^(ok|FAIL)[ \t]+\S+[ \t]+(?:[\d.]+s|\(cached\)|\[[^\]]+\])/gm)];
	const failedPkgs = pkgs.filter((m) => m[1] === "FAIL").length;
	const n = (s: string) => tests.filter((m) => m[1] === s).length;
	if (tests.length && !(failedPkgs > 0 && n("FAIL") === 0)) {
		return { runner: "go test", passed: n("PASS"), failed: n("FAIL"), skipped: n("SKIP"), unit: "tests" };
	}
	if (!pkgs.length) return undefined;
	return {
		runner: "go test",
		passed: pkgs.filter((m) => m[1] === "ok").length,
		failed: pkgs.filter((m) => m[1] === "FAIL").length,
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

/** "2 failed · 110 passed · 1 skipped" (failures first, zero counts left out). */
export function testSummaryText(s: TestSummary): string {
	const parts: string[] = [];
	if (s.failed) parts.push(`${s.failed} failed`);
	parts.push(`${s.passed} passed`);
	if (s.skipped) parts.push(`${s.skipped} skipped`);
	return `${s.runner}: ${parts.join(" · ")}${s.unit === "packages" ? " (packages)" : ""}`;
}
