import { join, relative } from 'node:path'
import z from 'zod/v4'
import type { DomainEvent, FactoryEventType } from '~/core/events/types.js'
import { isUnder } from '~/core/file-store/containment.js'
import type { SessionId } from '~/core/sessions/schema.js'
import type { Logger } from '~/lib/logger/logger.js'
import { copyUnlessRefused } from '~/lib/utils/fs-copy.js'
import type { FileSystem } from '~/platform/fs.js'
import type { AttachmentUploadedEvent, uploadEvents } from './state.js'

type UploadEvent = FactoryEventType<typeof uploadEvents>

const isUploadEvent = (event: DomainEvent): event is UploadEvent =>
	event.type === 'attachment_uploaded' || event.type === 'attachments_consumed' || event.type === 'attachment_deletion_completed'

const isUploaded = (event: DomainEvent): event is AttachmentUploadedEvent => event.type === 'attachment_uploaded'

/** The original session still uses the blobs its uploads reference, so deleting an upload in the fork must not release them. */
export function markUploadInherited(event: DomainEvent): DomainEvent {
	if (!isUploaded(event)) return event
	const inherited: AttachmentUploadedEvent = { ...event, inherited: true }
	return inherited
}

/** The agent can rewrite meta.json, so only what the copy changes is read; the rest goes over as it is. */
const metadataSchema = z.looseObject({ path: z.string(), usedInMessageId: z.string().optional() })

/** Copies the files of the uploads the fork's log knows, and makes their metadata those of the fork at that point of the log. */
export async function copyUploads(args: {
	fs: FileSystem
	sourceSessionDir: string
	targetSessionDir: string
	targetSessionId: SessionId
	events: readonly DomainEvent[]
	logger: Logger
}): Promise<void> {
	const { fs, sourceSessionDir, targetSessionDir } = args
	const uploadIds = new Set<string>()
	const consumed = new Set<string>()
	for (const event of args.events) {
		if (!isUploadEvent(event)) continue
		if (event.type === 'attachment_uploaded') uploadIds.add(event.uploadId)
		else if (event.type === 'attachment_deletion_completed') uploadIds.delete(event.uploadId)
		else if (event.type === 'attachments_consumed') event.uploadIds.forEach((id) => consumed.add(id))
	}
	for (const uploadId of uploadIds) {
		const sourceDir = join(sourceSessionDir, 'uploads', uploadId)
		await copyUnlessRefused(args.logger, sourceDir, async () => {
			if (!(await fs.exists(sourceDir))) return
			const targetDir = join(targetSessionDir, 'uploads', uploadId)
			await fs.mkdir(join(targetSessionDir, 'uploads'), { recursive: true })
			await fs.cp(sourceDir, targetDir, { recursive: true })

			const metadataPath = join(targetDir, 'meta.json')
			if (!(await fs.exists(metadataPath))) return
			const parsed = metadataSchema.safeParse(parseJson(await fs.readFile(metadataPath, 'utf-8')))
			if (!parsed.success) return
			const { usedInMessageId, ...metadata } = parsed.data
			await fs.writeFile(metadataPath, JSON.stringify({
				...metadata,
				sessionId: args.targetSessionId,
				path: isUnder(sourceSessionDir, metadata.path) ? join(targetSessionDir, relative(sourceSessionDir, metadata.path)) : metadata.path,
				usedInMessageId: consumed.has(uploadId) ? usedInMessageId : undefined,
			}, null, 2))
		})
	}
}

function parseJson(text: string): unknown {
	try {
		return JSON.parse(text)
	} catch {
		return undefined
	}
}
