import { dirname, join, relative } from 'node:path'
import type { DomainEvent } from '~/core/events/types.js'
import { isUnder } from '~/core/file-store/containment.js'
import type { FileSystem } from '~/platform/fs.js'
import type { ResourceInjectedEvent } from './state.js'

/** A directory of the original session and the one that stands for it in the fork. */
export interface MovedDirectory {
	from: string
	to: string
}

const isInjected = (event: DomainEvent): event is ResourceInjectedEvent => event.type === 'resource_injected'

function movedPath(path: string, moved: readonly MovedDirectory[]): string | undefined {
	const directory = moved.find(({ from }) => isUnder(from, path))
	return directory && join(directory.to, relative(directory.from, path))
}

/** Points an injected resource at the fork's own directory; a target outside the original session's directories is shared. */
export function moveInjectedResource(event: DomainEvent, moved: readonly MovedDirectory[]): DomainEvent {
	if (!isInjected(event) || event.targetDir === undefined) return event
	const targetDir = movedPath(event.targetDir, moved)
	if (targetDir === undefined) return event
	const movedEvent: ResourceInjectedEvent = { ...event, targetDir }
	return movedEvent
}

/** Copies the files of the resources in the original session's log, as they are now; one that is gone is left out. */
export async function copyInjectedResources(fs: FileSystem, events: readonly DomainEvent[], moved: readonly MovedDirectory[]): Promise<void> {
	for (const event of events) {
		if (!isInjected(event) || event.targetDir === undefined) continue
		const targetDir = movedPath(event.targetDir, moved)
		if (targetDir === undefined) continue
		for (const path of event.paths) {
			const source = join(event.targetDir, path)
			if (!(await fs.exists(source))) continue
			const target = join(targetDir, path)
			await fs.mkdir(dirname(target), { recursive: true })
			await fs.cp(source, target)
		}
	}
}
