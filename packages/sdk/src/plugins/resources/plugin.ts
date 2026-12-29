import { join, posix, resolve } from 'node:path'
import { isUnder } from '~/core/file-store/containment.js'
import { toAgentPath } from '~/core/file-store/file-store.js'
import z from 'zod/v4'
import { definePlugin } from '~/core/plugins/plugin-builder.js'
import type { SessionEnvironment } from '~/core/sessions/session-environment.js'
import { type ArchiveLimitOverrides, inspectZipArchive, removeUnpacked, unpackZip } from '~/lib/archive/index.js'
import { SessionSandbox } from '~/lib/sandbox/layout.js'
import { prepareWorkspaceCommand } from '~/lib/sandbox/workspace-command.js'
import { Ok } from '~/lib/utils/result.js'
import { confineFs, type FileSystem } from '~/platform/fs.js'
import type { ProcessRunner } from '~/platform/process.js'
import { ResourceBasenameSchema } from './filename.js'
import { RESOURCE_MANIFEST_FILENAME, type ResourceManifest, ResourceManifestSchema } from './manifest.js'
import {
	type PostInjectContext,
	type PostInjectExecOptions,
	type PostInjectHook,
	postInjectRules,
} from './post-inject.js'
import { type InjectedResource, type ResourcesState, resourceEvents } from './state.js'

const ARCHIVE_TIMEOUT_MS = 120_000
const ARCHIVE_MAX_BUFFER = 50 * 1024 * 1024

export interface ResourcesTargetDirArgs {
	sessionId: string
	sessionDir: string
	workspaceDir?: string
}

export type ResourcesTargetDir = string | ((args: ResourcesTargetDirArgs) => string | Promise<string>)

export interface ResourcesPluginConfig {
	targetDir?: ResourcesTargetDir
	/** Entry and expanded-size limits for each injected ZIP resource. */
	archiveLimits?: ArchiveLimitOverrides
	/**
	 * Called after a resource is written/extracted into `targetDir`, before the
	 * `resource_injected` event is emitted. Use `postInjectRules` for a declarative
	 * setup, or pass a custom async function for full control.
	 */
	postInject?: PostInjectHook
}

function makeExec(processRunner: ProcessRunner, environment: SessionEnvironment) {
	return async function exec(
		cmd: string,
		args: string[],
		options?: PostInjectExecOptions,
	): Promise<{ stdout: string; stderr: string }> {
		// Hooks run scripts the resource brought along, over a tree the agent may have written.
		const prepared = await prepareWorkspaceCommand(
			{ file: cmd, args, cwd: options?.cwd, env: options?.env, network: true },
			environment,
		)
		return processRunner.execFile(prepared.file, prepared.args, {
			timeout: options?.timeout ?? ARCHIVE_TIMEOUT_MS,
			maxBuffer: ARCHIVE_MAX_BUFFER,
			cwd: options?.cwd,
			env: prepared.env,
		})
	}
}

function normalizeArchiveEntryPath(path: string): string {
	return posix.normalize(path)
}

function isExcludedGitPath(path: string): boolean {
	const normalized = normalizeArchiveEntryPath(path)
	return normalized === '.git' || normalized.startsWith('.git/')
}

function getErrorCode(error: unknown): string | undefined {
	return error instanceof Error && 'code' in error && typeof error.code === 'string'
		? error.code
		: undefined
}

async function unlinkIfPresent(fs: FileSystem, path: string): Promise<void> {
	try {
		await fs.unlink(path)
	} catch (error) {
		if (getErrorCode(error) !== 'ENOENT') throw error
	}
}

/** Relative paths of all files under `root`. Throws on a link or another special file, without following it. */
async function listRegularFiles(fs: FileSystem, root: string): Promise<Set<string>> {
	const files = new Set<string>()
	const pending = ['']
	for (let dir = pending.pop(); dir !== undefined; dir = pending.pop()) {
		for (const name of await fs.readdir(join(root, dir))) {
			const path = posix.join(dir, name)
			const stats = await fs.lstat(join(root, path))
			if (stats.isDirectory()) pending.push(path)
			else if (stats.isFile()) files.add(path)
			else throw new Error(`ZIP extraction produced an entry that is neither a regular file nor a directory: ${path}`)
		}
	}
	return files
}

async function verifiedExtractedPaths(
	fs: FileSystem,
	stagingDir: string,
	entryPaths: readonly string[],
): Promise<string[]> {
	const paths = [...new Set(entryPaths
		.map(normalizeArchiveEntryPath)
		.filter(path => !isExcludedGitPath(path)))]
	// The copy into the workspace keeps links, so the whole tree is checked, whatever the listing said, and with `lstat`.
	// All reads are against the tree unzip just wrote — a platform that can share them should see one operation.
	const verify = async (): Promise<void> => {
		const files = await listRegularFiles(fs, stagingDir)
		for (const path of paths) {
			if (!files.has(path)) {
				throw new Error(`ZIP extraction did not produce a regular file: ${path}`)
			}
		}
	}
	await (fs.scopeReads ? fs.scopeReads(verify) : verify())
	return paths
}

async function resolveTargetDir(targetDir: ResourcesTargetDir | undefined, args: ResourcesTargetDirArgs): Promise<string> {
	const baseDir = args.workspaceDir ?? args.sessionDir
	if (targetDir === undefined) return baseDir

	const raw = typeof targetDir === 'function'
		? await targetDir(args)
		: targetDir
	return resolve(baseDir, raw)
}

export const resourcesPlugin = definePlugin('resources')
	.order(80)
	.pluginConfig<ResourcesPluginConfig>()
	.events([resourceEvents])
	.state<ResourcesState>({
		key: 'resources',
		initial: (): ResourcesState => ({ resources: [] }),
		reduce: (state, event) => {
			if (event.type === 'resource_injected') {
				const resource: InjectedResource = {
					resourceId: event.resourceId,
					slug: event.slug,
					name: event.name,
					filename: event.filename,
					mimeType: event.mimeType,
					paths: event.paths,
					targetDir: event.targetDir,
					injectedAt: event.injectedAt,
				}
				return { resources: [...state.resources, resource] }
			}
			return state
		},
	})
	.method('inject', {
		input: z.object({
			sessionId: z.string(),
			filename: z.string(),
			mimeType: z.string(),
			size: z.number(),
			fileBuffer: z.custom<Buffer>(),
			metadata: z.object({
				slug: z.string().optional(),
				name: z.string().optional(),
			}).optional(),
		}).superRefine((input, refinement) => {
			if (input.mimeType !== 'application/zip' && !ResourceBasenameSchema.safeParse(input.filename).success) {
				refinement.addIssue({
					code: 'custom',
					path: ['filename'],
					message: 'Resource filename must be a basename',
				})
			}
		}),
		output: z.object({
			resourceId: z.string(),
			paths: z.array(z.string()),
		}),
		handler: async (ctx, input) => {
			const fs = ctx.platform.fs
			const targetDir = await resolveTargetDir(ctx.pluginConfig?.targetDir, {
				sessionId: String(ctx.sessionId),
				sessionDir: ctx.environment.sessionDir,
				workspaceDir: ctx.environment.workspaceDir,
			})
			// Refused before anything is written there.
			const { sandboxed, sandbox } = ctx.environment
			if (sandboxed && sandbox instanceof SessionSandbox && !sandbox.coversWriting(ctx.environment, targetDir)) {
				throw new Error(`Cannot inject into ${targetDir}: commands of a sandboxed session cannot write there. Choose a directory in the session or the workspace, or list it in 'extraBinds' with mode 'rw'.`)
			}
			const exec = makeExec(ctx.platform.process, ctx.environment)
			const resourceId = crypto.randomUUID()
			const sessionRoots = [ctx.environment.sessionDir, ctx.environment.workspaceDir].filter((dir) => dir !== undefined)
			// Agent commands can write around the target, so a link there must not lead the host elsewhere.
			const targetRoots = sessionRoots.some((root) => isUnder(resolve(root), targetDir)) ? sessionRoots : [...sessionRoots, targetDir]
			const targetFs = confineFs(fs, targetRoots)
			let paths: string[]
			let manifest: ResourceManifest | null = null

			if (input.mimeType === 'application/zip') {
				// Outside the session directory: `unzip` works by path, and agent commands could change that path under it.
				const tempRoot = join(ctx.platform.tmpDir, `roj-resource-${resourceId}`)
				const tempPath = join(tempRoot, 'resource.zip')
				const stagingDir = join(tempRoot, 'staging')

				try {
					await fs.mkdir(tempRoot, { recursive: true, mode: 0o700 })
					await fs.mkdir(stagingDir, { recursive: true })
					await fs.writeFile(tempPath, input.fileBuffer)

					const inspection = await inspectZipArchive(ctx.platform.process, tempPath, {
						timeoutMs: ARCHIVE_TIMEOUT_MS,
						limits: ctx.pluginConfig?.archiveLimits,
					})
					if (!inspection.ok) {
						throw new Error(`ZIP inspection failed: ${inspection.error.message}`, { cause: inspection.error })
					}

					// `-x .git .git/*` so a stray .git entry in the ZIP can't overwrite the
					// worktree's gitdir pointer (which silently breaks every subsequent git
					// command in the workspace).
					await unpackZip(ctx.platform.process, tempPath, stagingDir, { exclude: ['.git', '.git/*'], timeoutMs: ARCHIVE_TIMEOUT_MS })

					paths = await verifiedExtractedPaths(
						fs,
						stagingDir,
						inspection.value.entries
							.filter(entry => entry.type === 'file')
							.map(entry => entry.name),
					)

					const manifestPath = join(stagingDir, RESOURCE_MANIFEST_FILENAME)
					try {
						const raw = await fs.readFile(manifestPath, 'utf-8')
						manifest = ResourceManifestSchema.parse(JSON.parse(raw))
						ctx.logger.info('resources.inject: loaded resource manifest', {
							filename: RESOURCE_MANIFEST_FILENAME,
							postInjectRules: manifest.postInject?.length ?? 0,
						})
					} catch (error) {
						if (getErrorCode(error) !== 'ENOENT') {
							ctx.logger.warn('resources.inject: invalid resource manifest, skipping', {
								filename: RESOURCE_MANIFEST_FILENAME,
								error: error instanceof Error ? error.message : String(error),
							})
						}
					} finally {
						await unlinkIfPresent(fs, manifestPath)
					}

					paths = paths.filter(path => normalizeArchiveEntryPath(path) !== RESOURCE_MANIFEST_FILENAME)
					// Exclude every root .git spelling before promoting the complete staging tree.
					await fs.rm(join(stagingDir, '.git'), { recursive: true, force: true })
					await confineFs(fs, [stagingDir, ...targetRoots]).cp(stagingDir, targetDir, { recursive: true, force: true })
				} finally {
					await removeUnpacked(ctx.platform, tempRoot)
				}
			} else {
				// Keep this check adjacent to the filesystem write as defense in depth.
				ResourceBasenameSchema.parse(input.filename)
				await targetFs.mkdir(targetDir, { recursive: true })
				const filePath = join(targetDir, input.filename)
				await targetFs.writeFile(filePath, input.fileBuffer)
				paths = [input.filename]
			}

			const postInjectCtx: PostInjectContext = {
				targetDir,
				sessionDir: ctx.environment.sessionDir,
				paths,
				filename: input.filename,
				mimeType: input.mimeType,
				logger: ctx.logger,
				exec,
				fs: targetFs,
			}

			if (ctx.pluginConfig?.postInject) {
				await ctx.pluginConfig.postInject(postInjectCtx)
			}

			if (manifest?.postInject && manifest.postInject.length > 0) {
				await postInjectRules(manifest.postInject)(postInjectCtx)
			}

			await ctx.emitEvent(resourceEvents.create('resource_injected', {
				resourceId,
				slug: input.metadata?.slug,
				name: input.metadata?.name,
				filename: input.filename,
				mimeType: input.mimeType,
				paths,
				targetDir,
				injectedAt: Date.now(),
			}))

			return Ok({ resourceId, paths })
		},
	})
	.systemPrompt((ctx) => {
		const { resources } = ctx.pluginState
		if (resources.length === 0) return null

		const lines = resources.map(r => {
			const label = r.name ?? r.slug ?? r.filename
			const target = r.targetDir ? ` in \`${toAgentPath(r.targetDir, ctx.environment)}\`` : ''
			return `- **${label}** (${r.filename}): ${r.paths.length} files${target}`
		})
		const targetDirs = [...new Set(resources.flatMap((r) => r.targetDir ? [toAgentPath(r.targetDir, ctx.environment)] : []))]
		const targetSummary = targetDirs.length === 1
			? `\`${targetDirs[0]}\``
			: targetDirs.length > 1 ? 'multiple target directories' : 'the configured target directory'

		return `## Injected Resources\n\nThe following resources have been extracted into your workspace (${targetSummary}):\n${lines.join('\n')}\n\nThese files are ready to use. Explore them with the filesystem tools.`
	})
	.build()
