export interface RemoteEntry {
	/** Opaque version marker: changes whenever the remote content changes. */
	rev: string;
	size?: number;
	/** The server's own name for the file when it differs from the normalized key (e.g. NFD Unicode). */
	raw?: string;
}

/**
 * A remote store holding one file per vault path. Keys are vault-relative paths with `/` separators.
 *
 * A batching backend (GitHub) stages put/delete and applies them atomically in flush(); until flush()
 * succeeds the remote is unchanged. Other backends apply each call immediately and need no flush().
 */
export interface Backend {
	readonly batching: boolean;
	list(): Promise<Map<string, RemoteEntry>>;
	get(key: string, entry: RemoteEntry): Promise<ArrayBuffer>;
	/** Store content and return its new rev. `prev` is the entry seen in the last list(), if any. */
	put(key: string, data: ArrayBuffer, prev?: RemoteEntry): Promise<string>;
	delete(key: string, prev: RemoteEntry): Promise<void>;
	flush?(): Promise<void>;
	/** For a batching backend: commit after this many file actions instead of once at the end. */
	readonly commitEvery?: number;
	/** The rev this backend would give these bytes, when revs are content hashes (lets sync skip downloads). */
	revFor?(data: ArrayBuffer): Promise<string>;
	/** Check connectivity and permissions; resolves to a short human-readable description. */
	test(): Promise<string>;
}

export type XmlParser = (xml: string) => Document;
