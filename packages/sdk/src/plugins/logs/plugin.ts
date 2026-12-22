import { resolve } from 'node:path'
import z from 'zod/v4'
import { SESSION_LOG_FILE } from '~/core/events/session-record.js'
import { definePlugin } from '~/core/plugins/plugin-builder.js'
import { Ok } from '~/lib/utils/result.js'
import { confineFs } from '~/platform/fs.js'

export const logsPlugin = definePlugin('logs')
	.order(120)
	.method('tail', {
		input: z.object({ since: z.number().int().min(0).optional() }),
		output: z.object({ lines: z.array(z.string()), offset: z.number() }),
		handler: async (ctx, input) => {
			const since = input.since ?? 0

			// Where the host keeps the log in rows, the cursor counts entries instead of
			// bytes. Both are opaque to the caller — it only ever hands `offset` back.
			const store = ctx.platform.sessionLog
			if (store !== undefined) {
				return Ok(await store.read(String(ctx.sessionId), since))
			}

			const logPath = resolve(ctx.environment.sessionDir, SESSION_LOG_FILE)
			const fs = confineFs(ctx.platform.fs, [ctx.environment.sessionDir], { links: 'refuse' })

			let fileSize: number
			try {
				const st = await fs.stat(logPath)
				fileSize = st.size
			} catch {
				return Ok({ lines: [], offset: 0 })
			}

			if (since >= fileSize) {
				return Ok({ lines: [], offset: fileSize })
			}

			const fh = await fs.open(logPath, 'r')
			try {
				const length = fileSize - since
				const buf = Buffer.alloc(length)
				await fh.read(buf, 0, length, since)
				const text = buf.toString('utf-8')
				const lines = text.split('\n').filter((l) => l.length > 0)
				return Ok({ lines, offset: fileSize })
			} finally {
				await fh.close()
			}
		},
	})
	.build()
