// Namespace-agnostic DOM helpers. Servers disagree on prefixes (d:, D:, lp1:, none), so match on localName.

export function childElements(parent: Node, localName: string): Element[] {
	const out: Element[] = [];
	const nodes = parent.childNodes;
	for (let i = 0; i < nodes.length; i++) {
		const n = nodes[i] as Element;
		if (n.nodeType === 1 && (n.localName ?? n.nodeName.replace(/^.*:/, "")) === localName) out.push(n);
	}
	return out;
}

export function descendants(root: Node, localName: string): Element[] {
	const out: Element[] = [];
	const walk = (node: Node) => {
		const nodes = node.childNodes;
		for (let i = 0; i < nodes.length; i++) {
			const n = nodes[i] as Element;
			if (n.nodeType !== 1) continue;
			if ((n.localName ?? n.nodeName.replace(/^.*:/, "")) === localName) out.push(n);
			walk(n);
		}
	};
	walk(root);
	return out;
}

export function childText(parent: Node, localName: string): string | undefined {
	const el = childElements(parent, localName)[0];
	return el ? (el.textContent ?? "") : undefined;
}

/**
 * The document element, checked to be `localName`. Browser DOMParsers do not throw on malformed XML: they
 * return the tree up to the error with a <parsererror> inserted, which would read as a truncated listing.
 */
export function documentRoot(doc: Document, localName: string, what: string): Element {
	const failed =
		doc.getElementsByTagName("parsererror").length > 0 ||
		doc.getElementsByTagNameNS("http://www.w3.org/1999/xhtml", "parsererror").length > 0;
	if (failed) throw new Error(`${what} failed: the server's response is not valid XML`);
	const root = doc.documentElement;
	const name = root && (root.localName ?? root.nodeName.replace(/^.*:/, ""));
	if (name !== localName) throw new Error(`${what} failed: unexpected response from the server (<${name ?? ""}> instead of <${localName}>)`);
	return root;
}
