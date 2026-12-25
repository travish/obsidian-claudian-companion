/**
 * Make `target`'s children look like `fresh`'s, keeping the nodes that are still there.
 *
 * Views that redraw often (the call's header and tiles, ten times a second in a replay) build
 * their content anew and then morph it into place. A node of the same kind at the same position is
 * kept and only its text, attributes and handlers change, so a pending double-click, the pointer
 * over a button, and keyboard focus survive the redraw. Anything else is replaced by the new node.
 */
export function morphChildren(target: Element, fresh: Element): void {
	const olds = Array.from(target.childNodes);
	const news = Array.from(fresh.childNodes);
	news.forEach((n, i) => {
		const o = olds[i];
		if (!o) target.appendChild(n);
		else if (sameKind(o, n)) morphNode(o, n);
		else target.replaceChild(n, o);
	});
	for (let i = news.length; i < olds.length; i++) olds[i].remove();
}

/** Handlers the views set as properties: copied over, so the kept node runs the new closures. */
const HANDLERS = ["onclick", "ondblclick", "onchange", "oninput", "onkeydown", "onpointerdown", "onpointerup"] as const;

/**
 * By node type, not `instanceof`: a pop-out window has its own `Element`, so its nodes fail an
 * instanceof check against the main window's.
 */
function isElement(node: Node): node is Element {
	return node.nodeType === 1; // Node.ELEMENT_NODE
}

function sameKind(o: Node, n: Node): boolean {
	if (o.nodeType !== n.nodeType) return false;
	if (!isElement(o) || !isElement(n)) return true;
	// Form controls keep state in properties (a select's choice, an input's value): always replace them.
	if (o.tagName !== n.tagName || o.tagName === "SELECT" || o.tagName === "INPUT" || o.tagName === "TEXTAREA") return false;
	// A tile stands for one agent: never reuse it for another.
	return (o as HTMLElement).dataset?.agentId === (n as HTMLElement).dataset?.agentId;
}

function morphNode(o: Node, n: Node): void {
	if (!isElement(o) || !isElement(n)) {
		if (o.nodeValue !== n.nodeValue) o.nodeValue = n.nodeValue;
		return;
	}
	for (const a of Array.from(o.attributes)) if (!n.hasAttribute(a.name)) o.removeAttribute(a.name);
	for (const a of Array.from(n.attributes)) if (o.getAttribute(a.name) !== a.value) o.setAttribute(a.name, a.value);
	for (const h of HANDLERS) {
		const oh = o as unknown as Record<string, unknown>;
		const nh = n as unknown as Record<string, unknown>;
		if (oh[h] !== nh[h]) oh[h] = nh[h];
	}
	morphChildren(o, n);
}
