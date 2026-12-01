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
