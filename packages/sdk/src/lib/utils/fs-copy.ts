import type { Logger } from '~/lib/logger/logger.js'

/** What a file system answers about the entry itself, unlike a full disk or an I/O error. */
const REFUSED_CODES = new Set(['EACCES', 'EPERM', 'EINVAL', 'ENOENT', 'ENOTDIR', 'EISDIR', 'EEXIST', 'ELOOP'])

/** Runs `copy` of the entry at `path`. An entry that cannot be copied is left out with a warning; other failures are thrown. */
export async function copyUnlessRefused(logger: Logger, path: string, copy: () => Promise<void>): Promise<void> {
	try {
		await copy()
	} catch (error) {
		if (!(error instanceof Error && 'code' in error && typeof error.code === 'string' && REFUSED_CODES.has(error.code))) throw error
		logger.warn('Entry left out of the copy', { path, error: error.message })
	}
}
