import { isAbsolute, join, relative } from 'node:path'
import { EVENTS_DIR, SESSION_LOG_FILE } from '~/core/events/session-record.js'
import type { FileSystem } from '~/platform/fs.js'
import type { ShellGrant, ShellMask } from '~/platform/shell.js'

/** Masks over the host's own record of the session, at every place where `grants` expose it, also under another name. */
export async function sessionRecordMasks(sessionDir: string, grants: readonly ShellGrant[], fs: FileSystem): Promise<ShellMask[]> {
	const canonical = (path: string) => fs.realpath(path).catch(() => path)
	const session = await canonical(sessionDir)
	const masks = new Map<string, ShellMask>()
	for (const grant of grants) {
		const inside = relative(await canonical(grant.source ?? grant.path), session)
		if (inside === '..' || inside.startsWith('../') || isAbsolute(inside)) continue
		for (const [name, kind] of [[EVENTS_DIR, 'directory'], [SESSION_LOG_FILE, 'file']] as const) {
			// A sandbox cannot create the place for a mask in a read-only grant, and nothing can write there either.
			if (grant.mode === 'ro' && !await fs.exists(join(session, name))) continue
			const path = join(grant.path, inside, name)
			masks.set(path, { path, kind })
		}
	}
	return [...masks.values()]
}
