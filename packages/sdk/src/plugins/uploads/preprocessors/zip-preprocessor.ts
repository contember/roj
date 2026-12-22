/**
 * ZIP Preprocessor
 *
 * Extracts ZIP contents via `unzip` CLI and recursively preprocesses files.
 * Each extracted file is processed by its matching preprocessor (markitdown for
 * documents, image classifier for images, nested zip for archives).
 * Full manifest is written to disk; extractedContent contains a structured summary.
 */

import { extname } from 'node:path'
import { ArchiveBudget, inspectZipArchive } from '~/lib/archive/index.js'
import { mapWithConcurrency } from '~/lib/utils/concurrency.js'
import type { Result } from '~/lib/utils/result.js'
import { Err, Ok } from '~/lib/utils/result.js'
import type { FileSystem } from '~/platform/fs.js'
import type { ProcessRunner } from '~/platform/process.js'
import type { Logger } from '../../../lib/logger/logger.js'
import {
	getPreprocessingSignal,
	preprocessingAbortError,
	type Preprocessor,
	type PreprocessorContext,
	type PreprocessorRegistry,
	type PreprocessorResult,
	requireLocalPath,
} from '../preprocessor.js'
import { fileUploadSource, type UploadSource } from '../source.js'
import { type Staging, storeOutput, withStaging } from './staging.js'

const MAX_DEPTH = 3
const ZIP_FILE_CONCURRENCY = 10
/** Directory levels whose files are processed and listed in the manifest. */
const MAX_LISTED_DEPTH = 10

interface ProcessedArchiveEntry {
	manifestEntry: string
	derivedPaths: string[]
	nestedArchiveError?: Error
}

const MIME_MAP: Record<string, string> = {
	'.pdf': 'application/pdf',
	'.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
	'.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
	'.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
	'.odt': 'application/vnd.oasis.opendocument.text',
	'.rtf': 'application/rtf',
	'.epub': 'application/epub+zip',
	'.zip': 'application/zip',
	'.html': 'text/html',
	'.htm': 'text/html',
	'.csv': 'text/csv',
	'.json': 'application/json',
	'.xml': 'application/xml',
	'.png': 'image/png',
	'.jpg': 'image/jpeg',
	'.jpeg': 'image/jpeg',
	'.gif': 'image/gif',
	'.webp': 'image/webp',
	'.txt': 'text/plain',
	'.md': 'text/markdown',
}

function getMimeType(filename: string): string | null {
	const ext = extname(filename).toLowerCase()
	return MIME_MAP[ext] ?? null
}

function makeExec(processRunner: ProcessRunner) {
	return (cmd: string, args: string[], signal?: AbortSignal) => processRunner.execFile(cmd, args, { timeout: 60_000, maxBuffer: 50 * 1024 * 1024, signal })
}

function formatSize(bytes: number): string {
	if (bytes < 1024) return `${bytes}B`
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`
	return `${(bytes / (1024 * 1024)).toFixed(1)}MB`
}

export interface ZipPreprocessorConfig {
	registry: PreprocessorRegistry
	logger: Logger
	/** Reads extracted entries for the preprocessors they are handed to. */
	fs: FileSystem
	process: ProcessRunner
	/** Holds the tools' input and output while they run; must not be a directory agent commands can write to. */
	tmpDir: string
	depth?: number
}

export class ZipPreprocessor implements Preprocessor {
	readonly name = 'zip'
	readonly supportedMimeTypes = ['application/zip']

	private readonly registry: PreprocessorRegistry
	private readonly logger: Logger
	private readonly fs: FileSystem
	private readonly processRunner: ProcessRunner
	private readonly tmpDir: string
	private readonly exec: (cmd: string, args: string[], signal?: AbortSignal) => Promise<{ stdout: string; stderr: string }>
	private readonly depth: number

	constructor(config: ZipPreprocessorConfig) {
		this.registry = config.registry
		this.logger = config.logger
		this.fs = config.fs
		this.processRunner = config.process
		this.tmpDir = config.tmpDir
		this.exec = makeExec(config.process)
		this.depth = config.depth ?? 0
	}

	async process(
		source: UploadSource,
		_mimeType: string,
		ctx: PreprocessorContext,
	): Promise<Result<PreprocessorResult, Error>> {
		const localPath = requireLocalPath(source, this.name)
		if (!localPath.ok) return localPath
		const signal = getPreprocessingSignal(ctx)
		if (signal.aborted) return Err(preprocessingAbortError(signal))
		if (this.depth >= MAX_DEPTH) {
			return Err(new Error(`ZIP nesting depth limit reached (max ${MAX_DEPTH})`))
		}
		return withStaging({ fs: this.fs, tmpDir: this.tmpDir }, source, localPath.value, (staging) => this.processStaged(staging, ctx, signal))
	}

	private async processStaged(staging: Staging, ctx: PreprocessorContext, signal: AbortSignal): Promise<Result<PreprocessorResult, Error>> {
		const filePath = staging.inputPath
		const archiveBudget = ctx.archiveBudget ?? new ArchiveBudget()
		const inspection = await inspectZipArchive(this.processRunner, filePath, {
			signal,
			limits: archiveBudget.limits,
		})
		if (!inspection.ok) {
			if (signal.aborted) return Err(preprocessingAbortError(signal))
			return Err(
				new Error(`ZIP inspection failed: ${inspection.error.message}`, {
					cause: inspection.error,
				}),
			)
		}
		if (signal.aborted) return Err(preprocessingAbortError(signal))
		const budgetResult = archiveBudget.consume(inspection.value)
		if (!budgetResult.ok) return Err(budgetResult.error)

		// Extract to disk via unzip
		const extractStore = ctx.files.scoped('extracted')
		const extractDirResult = await extractStore.containedPath('')
		if (!extractDirResult.ok) {
			return Err(new Error('Failed to resolve extraction directory'))
		}
		if (signal.aborted) return Err(preprocessingAbortError(signal))

		try {
			await this.exec('unzip', ['-o', '-q', filePath, '-d', staging.outputDir], signal)
			// An archive can carry permissions that keep its owner from reading what was extracted.
			await this.exec('chmod', ['-R', 'u+rwX', staging.outputDir], signal)
		} catch (error) {
			if (signal.aborted) return Err(preprocessingAbortError(signal))
			const message = error instanceof Error ? error.message : String(error)
			if (message.includes('ENOENT')) {
				return Err(new Error('unzip not found'))
			}
			return Err(new Error(`unzip failed: ${message}`))
		}
		if (signal.aborted) return Err(preprocessingAbortError(signal))

		const extracted = await storeOutput(this.fs, staging, extractStore)
		if (signal.aborted) return Err(preprocessingAbortError(signal))

		const files = extracted
			.filter(e => e.name.split('/').length <= MAX_LISTED_DEPTH)
			.sort((a, b) => a.name.localeCompare(b.name))

		const fileCount = files.length

		// Process files in parallel with bounded concurrency
		const processed = await mapWithConcurrency(files, ZIP_FILE_CONCURRENCY, async (file): Promise<ProcessedArchiveEntry> => {
			const collectedPaths: string[] = []
			if (signal.aborted) {
				return { manifestEntry: '', derivedPaths: collectedPaths }
			}

			const fileRealPath = await staging.output.containedPath(file.name)
			if (!fileRealPath.ok) {
				return {
					manifestEntry: `- ${file.name} (path resolution failed)`,
					derivedPaths: collectedPaths,
				}
			}

			const relativePath = `extracted/${file.name}`
			collectedPaths.push(relativePath)

			const mime = getMimeType(file.name)
			let contentSummary = ''

			if (mime) {
				// For nested ZIPs, create a new preprocessor with incremented depth
				let preprocessor = this.registry.getForMimeType(mime)
				if (mime === 'application/zip') {
					preprocessor = new ZipPreprocessor({
						registry: this.registry,
						logger: this.logger,
						fs: this.fs,
						process: this.processRunner,
						tmpDir: this.tmpDir,
						depth: this.depth + 1,
					})
				}

				if (preprocessor) {
					const entrySource = await fileUploadSource(this.fs, fileRealPath.value)
					const subResult = entrySource.ok
						? await preprocessor.process(entrySource.value, mime, {
								...ctx,
								filename: file.name,
								files: ctx.files.scoped(`extracted/${file.name}-content`),
								archiveBudget,
							})
						: entrySource
					if (subResult.ok) {
						if (subResult.value.derivedPaths) {
							for (const dp of subResult.value.derivedPaths) {
								collectedPaths.push(`extracted/${file.name}-content/${dp}`)
							}
						}
						if (subResult.value.extractedContent) {
							// Indent sub-content as nested lines, strip "Extracted files:" prefix
							const subContent = subResult.value.extractedContent.replace(/^Extracted files:\n/m, '')
							const indented = subContent.split('\n').map(l => `  ${l}`).join('\n')
							contentSummary = `\n${indented}`
						}
					} else {
						this.logger.warn('Sub-preprocessor failed', { file: file.name, error: subResult.error.message })
						if (mime === 'application/zip') {
							return {
								manifestEntry: `- ${file.name} (nested ZIP rejected)`,
								derivedPaths: collectedPaths,
								nestedArchiveError: subResult.error,
							}
						}
					}
				}
			}

			return {
				manifestEntry: `- ${file.name} (${formatSize(file.size ?? 0)})${contentSummary}`,
				derivedPaths: collectedPaths,
			}
		})
		if (signal.aborted) return Err(preprocessingAbortError(signal))
		const nestedArchiveError = processed.find(item => item.nestedArchiveError)?.nestedArchiveError
		if (nestedArchiveError) return Err(nestedArchiveError)

		const derivedPaths: string[] = []
		const manifest: string[] = []
		for (const item of processed) {
			derivedPaths.push(...item.derivedPaths)
			manifest.push(item.manifestEntry)
		}
		const fullManifest = `## ZIP Contents (${fileCount} files)\n\n${manifest.join('\n')}`

		// Write full manifest to disk
		if (signal.aborted) return Err(preprocessingAbortError(signal))
		const manifestWrite = await ctx.files.write('content.txt', fullManifest)
		if (!manifestWrite.ok) {
			return Err(new Error(`Failed to write ZIP manifest: ${manifestWrite.error}`))
		}
		derivedPaths.push('content.txt')

		this.logger.debug('ZIP processed', {
			filePath,
			filesExtracted: fileCount,
			totalSize: inspection.value.totalUncompressedSize,
			depth: this.depth,
		})

		return Ok({
			extractedContent: fullManifest,
			derivedPaths,
		})
	}
}
