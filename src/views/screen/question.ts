import { ToolRenderer, clipLines, renderResult, str } from "./common";
import { Rec, list, rec } from "../../data/json";

/** A question an agent asks you (`AskUserQuestion`; Codex's questions are translated to it). */
export interface Question {
	question: string;
	header?: string;
	options: { label: string; description?: string }[];
	multiSelect: boolean;
}

/** The questions in a call's input, or undefined when it doesn't have the expected shape. */
export function questionsOf(input: Rec): Question[] | undefined {
	const raw = list(input.questions);
	if (!raw.length) return undefined;
	const out: Question[] = [];
	for (const item of raw) {
		const q = rec(item);
		const question = typeof q?.question === "string" ? q.question.trim() : "";
		if (!q || !question) return undefined;
		const options: Question["options"] = [];
		for (const o of list(q.options)) {
			// Codex's options can be plain strings.
			if (typeof o === "string") {
				if (o.trim()) options.push({ label: o.trim() });
				continue;
			}
			const opt = rec(o);
			const label = typeof opt?.label === "string" ? opt.label.trim() : "";
			if (!label) continue;
			const description = typeof opt?.description === "string" && opt.description.trim() ? opt.description.trim() : undefined;
			options.push({ label, description });
		}
		const header = typeof q.header === "string" && q.header.trim() ? q.header.trim() : undefined;
		out.push({ question, header, options, multiSelect: q.multiSelect === true });
	}
	return out;
}

/**
 * The answers in Claude Code's result, by question index: it writes `"<question>"="<answer>"` for each,
 * separated by commas. Questions it doesn't name (a declined question, Codex's typed reply) are left out.
 */
export function answersOf(result: string | undefined, questions: Question[]): Map<number, string> {
	const out = new Map<number, string>();
	if (!result) return out;
	questions.forEach((q, i) => {
		const start = result.indexOf(`"${q.question}"="`);
		if (start < 0) return;
		const from = start + q.question.length + 4;
		// The answer ends at a quote followed by the next pair, a full stop, or the end.
		const end = /"(?=, "|\.(?:\s|$)|\s*$)/.exec(result.slice(from));
		if (end) out.set(i, result.slice(from, from + end.index));
	});
	return out;
}

/** Whether an option was chosen: the answer is its label, or (choosing several) one of its comma-separated parts. */
function chosen(answer: string | undefined, label: string, multi: boolean): boolean {
	if (answer === undefined) return false;
	if (answer === label) return true;
	return multi && answer.split(/,\s*/).includes(label);
}

/**
 * The questions and their options as text. Returns false when the input isn't a list of questions, so
 * the caller can show it as it is.
 */
export function renderQuestions(el: HTMLElement, call: Parameters<ToolRenderer>[1], answerIn?: string): boolean {
	const questions = questionsOf(call.input);
	if (!questions) return false;
	const answers = call.isError ? new Map<number, string>() : answersOf(call.result, questions);
	questions.forEach((q, i) => {
		const box = el.createDiv({ cls: "cc-question" });
		const head = box.createDiv({ cls: "cc-question-head" });
		if (q.header) head.createSpan({ cls: "cc-question-header", text: q.header });
		head.createSpan({ cls: "cc-question-text", text: q.question });
		if (q.multiSelect) box.createDiv({ cls: "cc-muted cc-question-multi", text: "Any number can be chosen." });
		const answer = answers.get(i);
		let matched = false;
		if (q.options.length) {
			const opts = box.createEl("ul", { cls: "cc-question-options" });
			for (const o of q.options) {
				const isChosen = chosen(answer, o.label, q.multiSelect);
				matched ||= isChosen;
				const li = opts.createEl("li", { cls: "cc-question-option" + (isChosen ? " is-chosen" : "") });
				li.createSpan({ cls: "cc-question-label", text: (isChosen ? "✓ " : "") + o.label });
				if (o.description) li.createSpan({ cls: "cc-muted cc-question-desc", text: o.description });
			}
		}
		// An answer of your own, not one of the options.
		if (answer !== undefined && !matched) box.createDiv({ cls: "cc-question-answer", text: `Answer: ${answer}` });
	});
	if (call.end === undefined) {
		el.createDiv({ cls: "cc-question-waiting", text: answerIn ? `Waiting for your answer in ${answerIn}.` : "Waiting for your answer." });
	} else if (!answers.size && call.result) {
		// Declined, or answered in words the result doesn't pair with the questions (Codex): show it as it is.
		el.createEl("pre", { cls: "cc-result", text: clipLines(call.result, 40) });
	}
	return true;
}

/** A plan sent for approval: its text, and the answer once given. The Plan section shows it in full. */
export const exitPlanMode: ToolRenderer = (el, call) => {
	const plan = str(call.input.plan).trim();
	el.createDiv({ cls: "cc-muted", text: call.end === undefined ? "Wants you to approve this plan. It is also in the Plan section." : "A plan sent for approval. It is also in the Plan section." });
	if (plan) el.createEl("pre", { cls: "cc-code", text: clipLines(plan, 40) });
	if (call.end !== undefined) renderResult(el, call, 20);
};
