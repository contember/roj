import { describe, expect, it, spyOn } from 'bun:test'
import type { Preset } from '~/core/preset/index.js'
import { filesystemPlugin } from '~/plugins/filesystem/index.js'
import { shellPlugin } from '~/plugins/shell/index.js'
import { createTestPreset } from '~/testing/preset-helpers.js'
import { applySandboxSettings, describeSandboxPosture, findIneffectiveSandboxes, parseUploadSettings, type RojConfig, sandboxBinds } from './user-config.js'

const bind = { path: '/opt/tools', mode: 'ro' as const }
const presetBind = { path: '/srv/preset', mode: 'rw' as const }

function preset(id: string, overrides?: Partial<Preset>): Preset {
	return { ...createTestPreset({ id }), ...overrides }
}

function pluginConfigOf(result: Preset, index = 0): unknown {
	return result.plugins?.[index].config
}

describe('applySandboxSettings', () => {
	describe('sandboxed precedence', () => {
		it('falls back to the top-level config when the preset is silent', () => {
			const config: RojConfig = { sandboxed: true, presets: [preset('a')] }
			expect(applySandboxSettings(config)[0].sandboxed).toBe(true)
		})

		it('keeps an explicit preset opt-out over an enabled top-level config', () => {
			const config: RojConfig = { sandboxed: true, presets: [preset('a', { sandboxed: false })] }
			expect(applySandboxSettings(config)[0].sandboxed).toBe(false)
		})

		it('keeps an explicit preset opt-in over a disabled top-level config', () => {
			const config: RojConfig = { sandboxed: false, presets: [preset('a', { sandboxed: true })] }
			expect(applySandboxSettings(config)[0].sandboxed).toBe(true)
		})

		it('defaults to off when neither level declares anything', () => {
			expect(applySandboxSettings({ presets: [preset('a')] })[0].sandboxed).toBe(false)
		})

		it('resolves each preset independently', () => {
			const config: RojConfig = {
				sandboxed: true,
				presets: [preset('a'), preset('b', { sandboxed: false })],
			}
			expect(applySandboxSettings(config).map(p => p.sandboxed)).toEqual([true, false])
		})

		it('leaves the input presets untouched', () => {
			const original = preset('a')
			applySandboxSettings({ sandboxed: true, presets: [original] })
			expect(original.sandboxed).toBeUndefined()
		})
	})

	describe('extraBinds precedence', () => {
		it('absolute and empty shell binds do not need a working directory', () => {
			const cwd = spyOn(process, 'cwd').mockImplementation(() => {
				throw new Error('no working directory')
			})
			try {
				for (const extraBinds of [[], [presetBind]]) {
					const config: RojConfig = { presets: [preset('a', { plugins: [shellPlugin.configure({ cwd: '/tmp', extraBinds })] })] }
					expect(sandboxBinds({ ...applySandboxSettings(config)[0], sandboxed: true }, undefined)).toEqual(extraBinds)
				}
			} finally {
				cwd.mockRestore()
			}
		})

		it('applies the top-level binds to a shell plugin that declares none', () => {
			const config: RojConfig = {
				extraBinds: [bind],
				presets: [preset('a', { plugins: [shellPlugin.configure({ cwd: '/tmp' })] })],
			}
			expect(pluginConfigOf(applySandboxSettings(config)[0])).toEqual({ cwd: '/tmp', extraBinds: [bind] })
		})

		it('keeps the binds the shell plugin declares itself', () => {
			const config: RojConfig = {
				extraBinds: [bind],
				presets: [preset('a', { plugins: [shellPlugin.configure({ cwd: '/tmp', extraBinds: [presetBind] })] })],
			}
			expect(pluginConfigOf(applySandboxSettings(config)[0])).toEqual({ cwd: '/tmp', extraBinds: [presetBind] })
		})

		it('treats an explicit empty preset list as a declaration and keeps it', () => {
			const config: RojConfig = {
				extraBinds: [bind],
				presets: [preset('a', { plugins: [shellPlugin.configure({ cwd: '/tmp', extraBinds: [] })] })],
			}
			expect(pluginConfigOf(applySandboxSettings(config)[0])).toEqual({ cwd: '/tmp', extraBinds: [] })
		})

		it('leaves other plugins alone', () => {
			const config: RojConfig = {
				extraBinds: [bind],
				presets: [preset('a', { plugins: [filesystemPlugin.configure({}), shellPlugin.configure({ cwd: '/tmp' })] })],
			}
			const result = applySandboxSettings(config)[0]
			expect(pluginConfigOf(result, 0)).toEqual({})
			expect(pluginConfigOf(result, 1)).toEqual({ cwd: '/tmp', extraBinds: [bind] })
		})

		it('is a no-op when the config declares no binds', () => {
			const plugins = [shellPlugin.configure({ cwd: '/tmp' })]
			const result = applySandboxSettings({ presets: [preset('a', { plugins })] })[0]
			expect(result.plugins).toBe(plugins)
		})

		it('treats an explicit empty top-level list as a declaration, like a preset-level one', () => {
			const config: RojConfig = {
				extraBinds: [],
				presets: [preset('a', { plugins: [shellPlugin.configure({ cwd: '/tmp' })] })],
			}
			expect(pluginConfigOf(applySandboxSettings(config)[0])).toEqual({ cwd: '/tmp', extraBinds: [] })
		})

		it('is a no-op for a preset that configures no plugins', () => {
			const result = applySandboxSettings({ extraBinds: [bind], presets: [preset('a')] })[0]
			expect(result.plugins).toBeUndefined()
		})
	})

	describe('the binds of a session', () => {
		const resolved = (overrides: Partial<Preset>, extraBinds?: RojConfig['extraBinds']) =>
			sandboxBinds(applySandboxSettings({ extraBinds, presets: [preset('a', { sandboxed: true, ...overrides })] })[0], extraBinds)

		it('follow the shell plugin, whose own list wins over the top-level one', () => {
			expect(resolved({ plugins: [shellPlugin.configure({ cwd: '/tmp', extraBinds: [presetBind] })] }, [bind])).toEqual([presetBind])
			expect(resolved({ plugins: [shellPlugin.configure({ cwd: '/tmp', extraBinds: [] })] }, [bind])).toEqual([])
		})

		it('fall back to the top-level list, also without a shell plugin', () => {
			expect(resolved({ plugins: [shellPlugin.configure({ cwd: '/tmp' })] }, [bind])).toEqual([bind])
			expect(resolved({}, [bind])).toEqual([bind])
			expect(resolved({})).toEqual([])
		})

		it('include the writable paths of the shell', () => {
			const plugins = [shellPlugin.configure({ cwd: '/tmp', extraBinds: [bind], sandbox: { enabled: true, writablePaths: ['/srv/out'] } })]
			expect(resolved({ plugins })).toEqual([bind, { path: '/srv/out', mode: 'rw' }])
		})

		it('follow the last of two shell plugins, the one whose configuration the session runs with', () => {
			const plugins = [
				shellPlugin.configure({ cwd: '/tmp', extraBinds: [bind] }),
				shellPlugin.configure({ cwd: '/tmp', extraBinds: [presetBind] }),
			]
			expect(resolved({ plugins })).toEqual([presetBind])
		})

		it('exist only for a session with confined commands', () => {
			expect(resolved({ sandboxed: false }, [bind])).toBeUndefined()
			expect(resolved({ sandboxed: false, plugins: [shellPlugin.configure({ cwd: '/tmp', sandboxed: true })] }, [bind])).toEqual([bind])
		})
	})
})

describe('describeSandboxPosture', () => {
	it('reports on when every preset is sandboxed', () => {
		expect(describeSandboxPosture([preset('a', { sandboxed: true })])).toBe('on')
	})

	it('reports off when no preset is sandboxed', () => {
		expect(describeSandboxPosture([preset('a', { sandboxed: false })])).toBe('off')
	})

	it('names both sides when presets disagree', () => {
		const presets = [preset('a', { sandboxed: true }), preset('b', { sandboxed: false })]
		expect(describeSandboxPosture(presets)).toBe('on for a; off for b')
	})
})

describe('findIneffectiveSandboxes', () => {
	const asking = { plugins: [shellPlugin.configure({ cwd: '/tmp', sandbox: { enabled: true, network: true } })] }
	const found = (settings: Omit<RojConfig, 'presets'>, overrides: Partial<Preset>) =>
		findIneffectiveSandboxes(applySandboxSettings({ ...settings, presets: [preset('a', overrides)] }))

	it('names a preset that enables the shell sandbox without being sandboxed', () => {
		expect(found({}, asking)).toEqual(['a'])
		expect(found({ sandboxed: true }, { ...asking, sandboxed: false })).toEqual(['a'])
	})

	it('is silent when the preset, the config or the shell plugin turns the sandbox on', () => {
		expect(found({}, { ...asking, sandboxed: true })).toEqual([])
		expect(found({ sandboxed: true }, asking)).toEqual([])
		expect(found({}, { plugins: [shellPlugin.configure({ cwd: '/tmp', sandboxed: true, sandbox: { enabled: true } })] })).toEqual([])
	})

	it('is silent when nothing asks for a sandbox', () => {
		expect(found({}, {})).toEqual([])
		expect(found({}, { plugins: [shellPlugin.configure({ cwd: '/tmp' })] })).toEqual([])
		expect(found({}, { plugins: [shellPlugin.configure({ cwd: '/tmp', sandbox: { enabled: false } })] })).toEqual([])
	})
})

describe('parseUploadSettings', () => {
	it('reads the limits of a config file', () => {
		expect(parseUploadSettings({ maxFileSize: 1024, processingTimeoutMs: 600_000, archiveLimits: { maxEntries: 50 } }, 'roj.config.ts')).toEqual({
			maxFileSize: 1024,
			processingTimeoutMs: 600_000,
			archiveLimits: { maxEntries: 50, maxTotalUncompressedSize: undefined },
		})
		expect(parseUploadSettings(undefined, 'roj.config.ts')).toBeUndefined()
	})

	it('refuses a value that is not a number', () => {
		expect(() => parseUploadSettings('100MB', 'roj.config.ts')).toThrow("'uploads' must be an object")
		expect(() => parseUploadSettings({ maxFileSize: '100MB' }, 'roj.config.ts')).toThrow("'uploads.maxFileSize' must be a number")
		expect(() => parseUploadSettings({ processingTimeoutMs: '10m' }, 'roj.config.ts')).toThrow("'uploads.processingTimeoutMs' must be a number")
		expect(() => parseUploadSettings([], 'roj.config.ts')).toThrow("'uploads' must be an object")
		expect(() => parseUploadSettings({ maxFileSizeBytes: 1024 }, 'roj.config.ts')).toThrow("'uploads' has unknown keys maxFileSizeBytes")
		expect(() => parseUploadSettings({ archiveLimits: { maxFiles: 5 } }, 'roj.config.ts')).toThrow(
			"'uploads.archiveLimits' has unknown keys maxFiles",
		)
		expect(() => parseUploadSettings({ archiveLimits: { maxEntries: '5' } }, 'roj.config.ts')).toThrow(
			"'uploads.archiveLimits.maxEntries' must be a number",
		)
	})
})
