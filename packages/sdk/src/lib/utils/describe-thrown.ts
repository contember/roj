/** Plugins can throw any value, also one that cannot be turned into a string. */
export function describeThrown(cause: unknown): string {
	try {
		return String(cause instanceof Error ? cause.message : cause)
	} catch {
		return 'unknown error'
	}
}
