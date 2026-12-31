import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { contentToString } from '~/core/llm/llm-log-types.js'
import { MockLLMProvider } from '~/core/llm/mock.js'
import { ToolCallId } from '~/core/tools/schema.js'
import { createNodePlatform, createTestPreset, TestHarness } from '~/testing/index.js'
import { filesystemPlugin } from './index.js'
import type { FilesystemPresetConfig } from './plugin.js'

// ============================================================================
// Test fixtures
// ============================================================================

let fixtureDir: string
let outsideDir: string

beforeAll(() => {
	const suffix = Math.random().toString(36).slice(2)
	fixtureDir = `/tmp/roj-fs-test-${suffix}`
	outsideDir = `/tmp/roj-fs-test-outside-${suffix}`
	fs.mkdirSync(fixtureDir, { recursive: true })
	fs.mkdirSync(outsideDir, { recursive: true })
	fs.writeFileSync(path.join(outsideDir, 'outside.txt'), 'Outside the root')

	// Create test files
	fs.writeFileSync(path.join(fixtureDir, 'hello.txt'), 'Hello, world!')
	fs.writeFileSync(path.join(fixtureDir, 'multiline.txt'), Array.from({ length: 20 }, (_, i) => `Line ${i + 1}`).join('\n'))

	// Create a minimal 1x1 PNG for image tests
	const onePixelPng = Buffer.from(
		'89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489000000'
			+ '0a49444154789c6300010000000500010d0a2db40000000049454e44ae426082',
		'hex',
	)
	fs.writeFileSync(path.join(fixtureDir, 'pixel.png'), onePixelPng)

	// Create subdirectory with files
	fs.mkdirSync(path.join(fixtureDir, 'subdir'), { recursive: true })
	fs.writeFileSync(path.join(fixtureDir, 'subdir', 'nested.txt'), 'Nested content')

	// Create a denied path directory
	fs.mkdirSync(path.join(fixtureDir, '.events'), { recursive: true })
	fs.writeFileSync(path.join(fixtureDir, '.events', 'secret.txt'), 'Should not be accessible')
})

afterAll(() => {
	fs.rmSync(fixtureDir, { recursive: true, force: true })
	fs.rmSync(outsideDir, { recursive: true, force: true })
})

// ============================================================================
// Helpers
// ============================================================================

function createFsPreset(pluginConfig?: Partial<FilesystemPresetConfig>, overrides?: Parameters<typeof createTestPreset>[0]) {
	const preset = createTestPreset({
		...overrides,
		plugins: [
			filesystemPlugin.configure({
				deniedPaths: ['.events'],
				...pluginConfig,
			}),
			...(overrides?.plugins ?? []),
		],
	})
	// Set workspaceDir so file paths within fixtureDir are allowed
	preset.workspaceDir = fixtureDir
	return preset
}

function createFsHarness(options: Omit<ConstructorParameters<typeof TestHarness>[0], 'systemPlugins'>) {
	return new TestHarness(options)
}

// ============================================================================
// Tests
// ============================================================================

describe('filesystem plugin', () => {
	// =========================================================================
	// read_file tool
	// =========================================================================

	describe('read_file tool', () => {
		it('read existing file → correct content', async () => {
			const filePath = path.join(fixtureDir, 'hello.txt')
			const harness = createFsHarness({
				presets: [createFsPreset()],
				llmProvider: MockLLMProvider.withSequence([
					{
						toolCalls: [{
							id: ToolCallId('tc1'),
							name: 'read_file',
							input: { path: filePath },
						}],
					},
					{ content: 'Done', toolCalls: [] },
				]),
			})

			const session = await harness.createSession('test')
			await session.sendAndWaitForIdle('Read file')

			const callHistory = harness.llmProvider.getCallHistory()
			expect(callHistory).toHaveLength(2)
			const toolMessages = callHistory[1].messages.filter((m) => m.role === 'tool')
			expect(toolMessages).toHaveLength(1)
			const result = JSON.parse(contentToString(toolMessages[0].content))
			expect(result.content).toBe('Hello, world!')

			await harness.shutdown()
		})

		it('read with offset and maxLines → correct slice', async () => {
			const filePath = path.join(fixtureDir, 'multiline.txt')
			const harness = createFsHarness({
				presets: [createFsPreset()],
				llmProvider: MockLLMProvider.withSequence([
					{
						toolCalls: [{
							id: ToolCallId('tc1'),
							name: 'read_file',
							input: { path: filePath, offset: 2, maxLines: 3 },
						}],
					},
					{ content: 'Done', toolCalls: [] },
				]),
			})

			const session = await harness.createSession('test')
			await session.sendAndWaitForIdle('Read file')

			const callHistory = harness.llmProvider.getCallHistory()
			const toolMessages = callHistory[1].messages.filter((m) => m.role === 'tool')
			const result = JSON.parse(contentToString(toolMessages[0].content))
			expect(result.content).toBe('Line 3\nLine 4\nLine 5')
			expect(result.totalLines).toBe(20)

			await harness.shutdown()
		})

		it('read non-existent file → error', async () => {
			const filePath = path.join(fixtureDir, 'does-not-exist.txt')
			const harness = createFsHarness({
				presets: [createFsPreset()],
				llmProvider: MockLLMProvider.withSequence([
					{
						toolCalls: [{
							id: ToolCallId('tc1'),
							name: 'read_file',
							input: { path: filePath },
						}],
					},
					{ content: 'Done', toolCalls: [] },
				]),
			})

			const session = await harness.createSession('test')
			await session.sendAndWaitForIdle('Read file')

			const callHistory = harness.llmProvider.getCallHistory()
			const toolMessages = callHistory[1].messages.filter((m) => m.role === 'tool')
			expect(toolMessages).toHaveLength(1)
			const content = toolMessages[0].content
			expect(content).toContain('Not found')

			await harness.shutdown()
		})

		it('read image file → file:// URL uses agent-visible input path, not resolved real path', async () => {
			// Regression: previously read_file returned file://<realPath>, which the
			// sandboxed FileStore then rejected when re-resolving on the next inference
			// (it only accepts agent-visible paths like /home/user/session/...). The URL
			// must echo input.path so it stays resolvable through fileStore.realPath().
			const filePath = path.join(fixtureDir, 'pixel.png')
			const harness = createFsHarness({
				presets: [createFsPreset()],
				llmProvider: MockLLMProvider.withSequence([
					{
						toolCalls: [{
							id: ToolCallId('tc1'),
							name: 'read_file',
							input: { path: filePath },
						}],
					},
					{ content: 'Done', toolCalls: [] },
				]),
			})

			const session = await harness.createSession('test')
			await session.sendAndWaitForIdle('Read image')

			const callHistory = harness.llmProvider.getCallHistory()
			const toolMessages = callHistory[1].messages.filter((m) => m.role === 'tool')
			expect(toolMessages).toHaveLength(1)
			const content = toolMessages[0].content
			expect(Array.isArray(content)).toBe(true)
			const blocks = content as Array<{ type: string; text?: string; imageUrl?: { url: string } }>
			const imageBlock = blocks.find((b) => b.type === 'image_url')
			expect(imageBlock).toBeDefined()
			expect(imageBlock?.imageUrl?.url).toBe(`file://${filePath}`)

			await harness.shutdown()
		})

		it('read a directory path → "is not a file" error', async () => {
			const dirPath = path.join(fixtureDir, 'subdir')
			const harness = createFsHarness({
				presets: [createFsPreset()],
				llmProvider: MockLLMProvider.withSequence([
					{
						toolCalls: [{
							id: ToolCallId('tc1'),
							name: 'read_file',
							input: { path: dirPath },
						}],
					},
					{ content: 'Done', toolCalls: [] },
				]),
			})

			const session = await harness.createSession('test')
			await session.sendAndWaitForIdle('Read file')

			const callHistory = harness.llmProvider.getCallHistory()
			const toolMessages = callHistory[1].messages.filter((m) => m.role === 'tool')
			const content = toolMessages[0].content
			expect(content).toContain('is not a file')

			await harness.shutdown()
		})
	})

	// =========================================================================
	// write_file tool
	// =========================================================================

	/** What one call of a tool returns to the model. */
	async function callTool(name: string, input: Record<string, unknown>, pluginConfig?: Partial<FilesystemPresetConfig>): Promise<string> {
		const harness = createFsHarness({
			presets: [createFsPreset(pluginConfig)],
			llmProvider: MockLLMProvider.withSequence([
				{ toolCalls: [{ id: ToolCallId('tc1'), name, input }] },
				{ content: 'Done', toolCalls: [] },
			]),
		})
		try {
			const session = await harness.createSession('test')
			await session.sendAndWaitForIdle('Go')
			const message = harness.llmProvider.getCallHistory()[1].messages.find((m) => m.role === 'tool')
			if (message === undefined) throw new Error('Expected a tool result')
			return contentToString(message.content)
		} finally {
			await harness.shutdown()
		}
	}

	describe('read_file of a file over maxReadSize', () => {
		const lineCount = 200_000
		const large = () => path.join(fixtureDir, 'large.log')
		beforeAll(() => fs.writeFileSync(large(), Array.from({ length: lineCount }, (_, i) => `Žluť ${i}`).join('\n')))
		const read = async (range: { offset?: number; maxLines?: number }, file = large()): Promise<unknown> =>
			JSON.parse(await callTool('read_file', { path: file, ...range }, { maxReadSize: 1000 }))

		it('returns the lines asked for, across the chunks it is read in', async () => {
			expect(fs.statSync(large()).size).toBeGreaterThan(2 * 1024 * 1024)
			expect(await read({ offset: 1, maxLines: 2 })).toMatchObject({ content: 'Žluť 1\nŽluť 2', truncated: true })
			for (const offset of [80_000, 150_000]) {
				expect(await read({ offset, maxLines: 1 })).toMatchObject({ content: `Žluť ${offset}` })
			}
			const end = await read({ offset: lineCount - 2 })
			expect(end).toMatchObject({ content: `Žluť ${lineCount - 2}\nŽluť ${lineCount - 1}` })
			expect(end).not.toHaveProperty('truncated')
			expect(await read({ offset: lineCount + 5 })).toMatchObject({ content: '' })
		})

		it('returns no more than maxReadSize, without half a character', async () => {
			const file = path.join(fixtureDir, 'one-line.txt')
			fs.writeFileSync(file, `a${'ž'.repeat(2000)}`)
			expect(await read({ offset: 0 }, file)).toMatchObject({ content: `a${'ž'.repeat(499)}`, truncated: true })
		})

		it('says that a section is cut only when the file goes on after it', async () => {
			const file = path.join(fixtureDir, 'two-lines.txt')
			fs.writeFileSync(file, `first\n${'x'.repeat(1000)}`)
			const end = await read({ offset: 1 }, file)
			expect(end).toMatchObject({ content: 'x'.repeat(1000) })
			expect(end).not.toHaveProperty('truncated')
			fs.appendFileSync(file, 'x')
			expect(await read({ offset: 1 }, file)).toMatchObject({ content: 'x'.repeat(1000), truncated: true })
		})

		it('asks for a range when there is none', async () => {
			expect(await callTool('read_file', { path: large() }, { maxReadSize: 1000 })).toContain('Use offset and maxLines')
		})
	})

	describe('replace_in_file tool', () => {
		const target = () => path.join(fixtureDir, 'replace.txt')
		const replace = (searchValue: string, replaceValue: string) => callTool('replace_in_file', { path: target(), searchValue, replaceValue })

		it('leaves a file in another encoding as it is', async () => {
			// "žlutý kůň" in windows-1250
			const bytes = Buffer.from([0x9e, 0x6c, 0x75, 0x74, 0xfd, 0x20, 0x6b, 0xf9, 0xf2])
			fs.writeFileSync(target(), bytes)
			expect(await replace('lut', 'LUT')).toContain('is not UTF-8')
			expect(fs.readFileSync(target()).equals(bytes)).toBe(true)
		})

		it('refuses an empty text to find', async () => {
			fs.writeFileSync(target(), 'abc')
			expect(await replace('', '-')).toContain('must not be empty')
			expect(fs.readFileSync(target(), 'utf-8')).toBe('abc')
		})

		it('keeps the byte order mark', async () => {
			fs.writeFileSync(target(), '\uFEFFžlutý')
			expect(await replace('žlutý', 'modrý')).toContain('Replaced 1 occurrence')
			expect(fs.readFileSync(target(), 'utf-8')).toBe('\uFEFFmodrý')
		})
	})

	describe('write_file tool', () => {
		it('write file → file created with correct content', async () => {
			const filePath = path.join(fixtureDir, 'written.txt')
			const harness = createFsHarness({
				presets: [createFsPreset()],
				llmProvider: MockLLMProvider.withSequence([
					{
						toolCalls: [{
							id: ToolCallId('tc1'),
							name: 'write_file',
							input: { path: filePath, content: 'Written content' },
						}],
					},
					{ content: 'Done', toolCalls: [] },
				]),
			})

			const session = await harness.createSession('test')
			await session.sendAndWaitForIdle('Write file')

			const content = fs.readFileSync(filePath, 'utf-8')
			expect(content).toBe('Written content')

			fs.unlinkSync(filePath)
			await harness.shutdown()
		})

		it('write to nested path → parent directories created', async () => {
			const filePath = path.join(fixtureDir, 'new-dir', 'deep', 'file.txt')
			const harness = createFsHarness({
				presets: [createFsPreset()],
				llmProvider: MockLLMProvider.withSequence([
					{
						toolCalls: [{
							id: ToolCallId('tc1'),
							name: 'write_file',
							input: { path: filePath, content: 'Deep content' },
						}],
					},
					{ content: 'Done', toolCalls: [] },
				]),
			})

			const session = await harness.createSession('test')
			await session.sendAndWaitForIdle('Write file')

			const content = fs.readFileSync(filePath, 'utf-8')
			expect(content).toBe('Deep content')

			fs.rmSync(path.join(fixtureDir, 'new-dir'), { recursive: true })
			await harness.shutdown()
		})

		it('write to denied path → access denied', async () => {
			const filePath = path.join(fixtureDir, '.events', 'blocked.txt')
			const harness = createFsHarness({
				presets: [createFsPreset()],
				llmProvider: MockLLMProvider.withSequence([
					{
						toolCalls: [{
							id: ToolCallId('tc1'),
							name: 'write_file',
							input: { path: filePath, content: 'Should fail' },
						}],
					},
					{ content: 'Done', toolCalls: [] },
				]),
			})

			const session = await harness.createSession('test')
			await session.sendAndWaitForIdle('Write file')

			const callHistory = harness.llmProvider.getCallHistory()
			const toolMessages = callHistory[1].messages.filter((m) => m.role === 'tool')
			const content = toolMessages[0].content
			expect(content).toContain('denied')

			await harness.shutdown()
		})
	})

	// =========================================================================
	// list_directory tool
	// =========================================================================

	describe('list_directory tool', () => {
		it('list directory → returns files and subdirectories', async () => {
			const harness = createFsHarness({
				presets: [createFsPreset()],
				llmProvider: MockLLMProvider.withSequence([
					{
						toolCalls: [{
							id: ToolCallId('tc1'),
							name: 'list_directory',
							input: { path: fixtureDir, includeHidden: false },
						}],
					},
					{ content: 'Done', toolCalls: [] },
				]),
			})

			const session = await harness.createSession('test')
			await session.sendAndWaitForIdle('List dir')

			const callHistory = harness.llmProvider.getCallHistory()
			const toolMessages = callHistory[1].messages.filter((m) => m.role === 'tool')
			const content = toolMessages[0].content
			expect(content).toContain('hello.txt')
			expect(content).toContain('subdir')

			await harness.shutdown()
		})

		it('recursive: true → nested entries included', async () => {
			const harness = createFsHarness({
				presets: [createFsPreset()],
				llmProvider: MockLLMProvider.withSequence([
					{
						toolCalls: [{
							id: ToolCallId('tc1'),
							name: 'list_directory',
							input: { path: fixtureDir, recursive: true, includeHidden: false },
						}],
					},
					{ content: 'Done', toolCalls: [] },
				]),
			})

			const session = await harness.createSession('test')
			await session.sendAndWaitForIdle('List dir')

			const callHistory = harness.llmProvider.getCallHistory()
			const toolMessages = callHistory[1].messages.filter((m) => m.role === 'tool')
			const content = toolMessages[0].content
			expect(content).toContain('nested.txt')

			await harness.shutdown()
		})

		it('list non-existent path → error', async () => {
			const dirPath = path.join(fixtureDir, 'nonexistent-dir')
			const harness = createFsHarness({
				presets: [createFsPreset()],
				llmProvider: MockLLMProvider.withSequence([
					{
						toolCalls: [{
							id: ToolCallId('tc1'),
							name: 'list_directory',
							input: { path: dirPath },
						}],
					},
					{ content: 'Done', toolCalls: [] },
				]),
			})

			const session = await harness.createSession('test')
			await session.sendAndWaitForIdle('List dir')

			const callHistory = harness.llmProvider.getCallHistory()
			const toolMessages = callHistory[1].messages.filter((m) => m.role === 'tool')
			const content = toolMessages[0].content
			expect(content).toContain('Not found')

			await harness.shutdown()
		})

		it('list file path → "is not a directory" error', async () => {
			const filePath = path.join(fixtureDir, 'hello.txt')
			const harness = createFsHarness({
				presets: [createFsPreset()],
				llmProvider: MockLLMProvider.withSequence([
					{
						toolCalls: [{
							id: ToolCallId('tc1'),
							name: 'list_directory',
							input: { path: filePath },
						}],
					},
					{ content: 'Done', toolCalls: [] },
				]),
			})

			const session = await harness.createSession('test')
			await session.sendAndWaitForIdle('List dir')

			const callHistory = harness.llmProvider.getCallHistory()
			const toolMessages = callHistory[1].messages.filter((m) => m.role === 'tool')
			const content = toolMessages[0].content
			expect(content).toContain('is not a directory')

			await harness.shutdown()
		})
	})

	// =========================================================================
	// Path containment
	// =========================================================================

	describe('path containment', () => {
		it('read through a link that stays inside the root → allowed', async () => {
			const linkPath = path.join(fixtureDir, 'hello-link.txt')
			fs.symlinkSync(path.join(fixtureDir, 'hello.txt'), linkPath)
			const harness = createFsHarness({
				presets: [createFsPreset()],
				llmProvider: MockLLMProvider.withSequence([
					{
						toolCalls: [{
							id: ToolCallId('tc1'),
							name: 'read_file',
							input: { path: linkPath },
						}],
					},
					{ content: 'Done', toolCalls: [] },
				]),
			})

			const session = await harness.createSession('test')
			await session.sendAndWaitForIdle('Read file')

			const callHistory = harness.llmProvider.getCallHistory()
			const toolMessages = callHistory[1].messages.filter((m) => m.role === 'tool')
			const result = JSON.parse(contentToString(toolMessages[0].content))
			expect(result.content).toBe('Hello, world!')

			fs.unlinkSync(linkPath)
			await harness.shutdown()
		})

		it('read through a link that leaves the root → rejected', async () => {
			const linkPath = path.join(fixtureDir, 'escape.txt')
			fs.symlinkSync(path.join(outsideDir, 'outside.txt'), linkPath)
			const harness = createFsHarness({
				presets: [createFsPreset()],
				llmProvider: MockLLMProvider.withSequence([
					{
						toolCalls: [{
							id: ToolCallId('tc1'),
							name: 'read_file',
							input: { path: linkPath },
						}],
					},
					{ content: 'Done', toolCalls: [] },
				]),
			})

			const session = await harness.createSession('test')
			await session.sendAndWaitForIdle('Read file')

			const callHistory = harness.llmProvider.getCallHistory()
			const toolMessages = callHistory[1].messages.filter((m) => m.role === 'tool')
			const content = contentToString(toolMessages[0].content)
			expect(content).toContain('outside allowed directories')
			expect(content).not.toContain('Outside the root')

			fs.unlinkSync(linkPath)
			await harness.shutdown()
		})

		it('write through a directory link that leaves the root → rejected', async () => {
			const linkDir = path.join(fixtureDir, 'escape-dir')
			fs.symlinkSync(outsideDir, linkDir)
			const harness = createFsHarness({
				presets: [createFsPreset()],
				llmProvider: MockLLMProvider.withSequence([
					{
						toolCalls: [{
							id: ToolCallId('tc1'),
							name: 'write_file',
							input: { path: path.join(linkDir, 'planted.txt'), content: 'Planted' },
						}],
					},
					{ content: 'Done', toolCalls: [] },
				]),
			})

			const session = await harness.createSession('test')
			await session.sendAndWaitForIdle('Write file')

			expect(fs.existsSync(path.join(outsideDir, 'planted.txt'))).toBe(false)

			fs.unlinkSync(linkDir)
			await harness.shutdown()
		})

		it.skipIf(createNodePlatform().fs.confine === undefined)('the listing methods leave out a link that leaves the root', async () => {
			const link = path.join(fixtureDir, 'escape-entry.txt')
			fs.symlinkSync(path.join(outsideDir, 'outside.txt'), link)
			const harness = createFsHarness({
				presets: [createFsPreset()],
				llmProvider: MockLLMProvider.withFixedResponse({ content: 'Done', toolCalls: [] }),
			})
			const session = await harness.createSession('test')
			for (const recursive of [false, true]) {
				const result = await session.callPluginMethod('filesystem.listWorkspace', { recursive })
				if (!result.ok) throw new Error('Expected a listing')
				expect(JSON.stringify(result.value)).toContain('subdir')
				expect(JSON.stringify(result.value)).not.toContain('escape-entry')
			}
			const opened = await harness.sessionManager.getSession(session.sessionId)
			if (!opened.ok) throw new Error('Expected the session')
			const inSession = path.join(opened.value.environment.sessionDir, 'escape-entry.txt')
			fs.symlinkSync(path.join(outsideDir, 'outside.txt'), inSession)
			const listed = await session.callPluginMethod('filesystem.listSession', {})
			expect(listed.ok).toBe(true)
			expect(JSON.stringify(listed)).not.toContain('escape-entry')
			fs.unlinkSync(link)
			await harness.shutdown()
		})

		it('the listing methods refuse a sub-path that leaves the root', async () => {
			const linkDir = path.join(fixtureDir, 'escape-listing')
			fs.symlinkSync(outsideDir, linkDir)
			const harness = createFsHarness({
				presets: [createFsPreset()],
				llmProvider: MockLLMProvider.withFixedResponse({ content: 'Done', toolCalls: [] }),
			})

			const session = await harness.createSession('test')
			for (const recursive of [false, true]) {
				const result = await session.callPluginMethod('filesystem.listWorkspace', {
					path: 'escape-listing',
					recursive,
				})
				expect(result.ok).toBe(false)
			}
			// The same directory reached without the link still lists.
			const allowed = await session.callPluginMethod('filesystem.listWorkspace', { path: 'subdir' })
			expect(allowed.ok).toBe(true)

			fs.unlinkSync(linkDir)
			await harness.shutdown()
		})
	})

	// =========================================================================
	// Auto-truncation
	// =========================================================================

	describe('auto-truncation', () => {
		it('large file without explicit range → auto-truncated with head+tail', async () => {
			const largeFilePath = path.join(fixtureDir, 'large.txt')
			const lines = Array.from({ length: 1000 }, (_, i) => `Line ${i + 1}: ${'x'.repeat(100)}`)
			fs.writeFileSync(largeFilePath, lines.join('\n'))

			const harness = createFsHarness({
				presets: [createFsPreset({
					maxTokens: 100,
				})],
				llmProvider: MockLLMProvider.withSequence([
					{
						toolCalls: [{
							id: ToolCallId('tc1'),
							name: 'read_file',
							input: { path: largeFilePath },
						}],
					},
					{ content: 'Done', toolCalls: [] },
				]),
			})

			const session = await harness.createSession('test')
			await session.sendAndWaitForIdle('Read file')

			const callHistory = harness.llmProvider.getCallHistory()
			const toolMessages = callHistory[1].messages.filter((m) => m.role === 'tool')
			const result = JSON.parse(contentToString(toolMessages[0].content))
			expect(result.truncated).toBe(true)
			expect(result.content).toContain('truncated')
			expect(result.content).toContain('Line 1:')
			expect(result.totalLines).toBe(1000)

			fs.unlinkSync(largeFilePath)
			await harness.shutdown()
		})
	})

	// =========================================================================
	// Denied paths
	// =========================================================================

	describe('denied paths', () => {
		it('read in denied path → access denied', async () => {
			const filePath = path.join(fixtureDir, '.events', 'secret.txt')
			const harness = createFsHarness({
				presets: [createFsPreset()],
				llmProvider: MockLLMProvider.withSequence([
					{
						toolCalls: [{
							id: ToolCallId('tc1'),
							name: 'read_file',
							input: { path: filePath },
						}],
					},
					{ content: 'Done', toolCalls: [] },
				]),
			})

			const session = await harness.createSession('test')
			await session.sendAndWaitForIdle('Read file')

			const callHistory = harness.llmProvider.getCallHistory()
			const toolMessages = callHistory[1].messages.filter((m) => m.role === 'tool')
			const content = toolMessages[0].content
			expect(content).toContain('denied')

			await harness.shutdown()
		})
	})

	// =========================================================================
	// Disabled
	// =========================================================================

	describe('disabled', () => {
		it('enabled: false at agent level → no filesystem tools', async () => {
			const harness = createFsHarness({
				presets: [createFsPreset(undefined, {
					orchestratorPlugins: [
						filesystemPlugin.configureAgent({ enabled: false }),
					],
				})],
				llmProvider: MockLLMProvider.withFixedResponse({ content: 'Ok', toolCalls: [] }),
			})

			const session = await harness.createSession('test')
			await session.sendAndWaitForIdle('Hi')

			const lastRequest = harness.llmProvider.getLastRequest()
			const toolNames = lastRequest?.tools?.map((t) => t.name) ?? []
			expect(toolNames).not.toContain('read_file')
			expect(toolNames).not.toContain('write_file')
			expect(toolNames).not.toContain('list_directory')

			await harness.shutdown()
		})
	})
})
