import { describe, expect, it } from 'bun:test'
import { BaseLogger, type LogContext, type Logger, type LogLevel } from '~/lib/logger/logger.js'
import { createNodePlatform } from '~/testing/node-platform.js'
import { type PostInjectContext, postInjectRules } from './post-inject.js'

class RecordingLogger extends BaseLogger {
	readonly level: LogLevel = 'debug'
	readonly entries: Array<{ level: LogLevel; message: string }> = []
	protected log(level: LogLevel, message: string, _context?: LogContext): void {
		this.entries.push({ level, message })
	}
	child(): Logger {
		return this
	}
}

function contextWithFailingProbe(logger: Logger, ran: string[]): PostInjectContext {
	const fs = createNodePlatform().fs
	return {
		targetDir: '/target',
		sessionDir: '/session',
		paths: [],
		filename: 'resource.zip',
		mimeType: 'application/zip',
		logger,
		exec: async (cmd) => {
			ran.push(cmd)
			return { stdout: '', stderr: '' }
		},
		fs: {
			...fs,
			exists: async () => {
				throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' })
			},
		},
	}
}

describe('postInjectRules', () => {
	it('treats a probe that cannot be checked as a failing rule and goes on with the next one', async () => {
		const logger = new RecordingLogger()
		const ran: string[] = []
		const hook = postInjectRules([{ name: 'install', when: 'package.json', run: ['bun', 'install'] }, { name: 'always', run: ['true'] }])

		await hook(contextWithFailingProbe(logger, ran))

		expect(ran).toEqual(['true'])
		expect(logger.entries).toContainEqual({ level: 'warn', message: 'resources.postInject: "install" failed' })
	})

	it('aborts on a probe that cannot be checked when the rule does not continue on error', async () => {
		const ran: string[] = []
		const hook = postInjectRules([{ when: 'package.json', run: ['bun', 'install'], continueOnError: false }, { run: ['true'] }])

		await expect(hook(contextWithFailingProbe(new RecordingLogger(), ran))).rejects.toThrow('EIO')
		expect(ran).toEqual([])
	})
})
