import { dirname, join, relative, sep } from 'node:path'
import type { DomainEvent } from '~/core/events/types.js'
import { isUnder } from '~/core/file-store/containment.js'
import type { SessionId } from '~/core/sessions/schema.js'
import type { Logger } from '~/lib/logger/logger.js'
import { copyUnlessRefused } from '~/lib/utils/fs-copy.js'
import { confineFs, type FileSystem } from '~/platform/fs.js'
import type { ResourceInjectedEvent } from './state.js'

export interface ForkedDirectories {
	source: { sessionId: SessionId; sessionDir: string; workspaceDir?: string }
	target: { sessionId: SessionId; sessionDir: string; workspaceDir?: string }
}

const isInjected = (event: DomainEvent): event is ResourceInjectedEvent => event.type === 'resource_injected'

/** The directory that stands for `path` in the fork; undefined for one that does not belong to the source session. */
function movedPath(path: string, { source, target }: ForkedDirectories): string | undefined {
	if (isUnder(source.sessionDir, path)) return join(target.sessionDir, relative(source.sessionDir, path))
	if (source.workspaceDir !== undefined && isUnder(source.workspaceDir, path)) {
		return join(target.workspaceDir ?? target.sessionDir, relative(source.workspaceDir, path))
	}
	// A host may keep a directory for each session elsewhere.
	const parts = path.split(sep)
	if (!parts.some((part) => part === source.sessionId)) return undefined
	return parts.map((part) => (part === source.sessionId ? target.sessionId : part)).join(sep)
}

/** Points an injected resource at the fork's own directory; a target that is not of the source session is shared. */
export function moveInjectedResource(event: DomainEvent, directories: ForkedDirectories): DomainEvent {
	if (!isInjected(event) || event.targetDir === undefined) return event
	const targetDir = movedPath(event.targetDir, directories)
	if (targetDir === undefined) return event
	const moved: ResourceInjectedEvent = { ...event, targetDir }
	return moved
}

/**
 * Copies the files of the resources in the source session's log, as they are now. The agent can replace them, so what is
 * no longer a regular file is left out: a link could lead to files of the host, or back into the source session.
 */
export async function copyInjectedResources(args: {
	fs: FileSystem
	events: readonly DomainEvent[]
	directories: ForkedDirectories
	logger: Logger
}): Promise<void> {
	const { source, target } = args.directories
	const own = [source.sessionDir, source.workspaceDir, target.sessionDir, target.workspaceDir].filter((dir) => dir !== undefined)
	for (const event of args.events) {
		if (!isInjected(event) || event.targetDir === undefined) continue
		const { targetDir: from, paths } = event
		const to = movedPath(from, args.directories)
		if (to === undefined) continue
		const isOwn = own.some((dir) => isUnder(dir, from))
		const fs = confineFs(args.fs, isOwn ? own : [from, to], { links: 'refuse' })
		for (const path of paths) {
			await copyUnlessRefused(args.logger, join(from, path), async () => {
				if (!(await fs.lstat(join(from, path))).isFile()) return
				await fs.mkdir(dirname(join(to, path)), { recursive: true })
				await fs.cp(join(from, path), join(to, path))
			})
		}
	}
}
