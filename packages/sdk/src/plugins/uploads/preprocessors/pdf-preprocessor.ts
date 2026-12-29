/**
 * PDF Preprocessor
 *
 * Dedicated PDF pipeline:
 *
 * 1. Text extraction via `pdftotext` (poppler-utils, C++) — ~1 s for a
 *    3 MB PDF. Replaces markitdown/pdfminer.six (~22 s for the same file)
 *    because PDFs in practice don't carry the rich markdown structure
 *    that justifies the slower backend.
 *
 * 2. Image extraction via `pdfimages -all` — keeps the original embedded
 *    format (JPEG stays JPEG) instead of re-encoding everything to PNG
 *    (~10× faster, much smaller files).
 *
 * 3. Text and image extraction run in parallel.
 *
 * 4. Images stream into the classifier as soon as `pdfimages` writes them
 *    to disk — the classifier doesn't wait for the whole extraction to
 *    finish. A density filter (bytes/pixel) drops alpha masks and overlay
 *    layers before the vision call.
 */

import { sleep } from '../../../lib/utils/sleep.js'
import { join } from 'node:path'
import type { Result } from '~/lib/utils/result.js'
import { Err, Ok } from '~/lib/utils/result.js'
import type { FileSystem } from '~/platform/fs.js'
import type { ProcessRunner } from '~/platform/process.js'
import type { Logger } from '../../../lib/logger/logger.js'
import {
	getPreprocessingSignal,
	preprocessingAbortError,
	throwIfPreprocessingAborted,
	type Preprocessor,
	type PreprocessorContext,
	type PreprocessorRegistry,
	type PreprocessorResult,
	requireLocalPath,
} from '../preprocessor.js'
import { fileUploadSource, type UploadSource } from '../source.js'
import { type Staging, storeOutput, withStaging } from './staging.js'
import {
	getImageDimensions,
	guessImageMime,
	IMAGE_EXT_RE,
	MIN_IMAGE_DENSITY_BYTES_PER_PX,
	MIN_IMAGE_PIXELS,
	shouldClassifyImage,
} from './markitdown-preprocessor.js'

const PDFTOTEXT_TIMEOUT_MS = 60_000
const PDFIMAGES_TIMEOUT_MS = 5 * 60_000

const MAX_IMAGES = 20
const CLASSIFY_CONCURRENCY = 10
const STREAM_POLL_INTERVAL_MS = 250

const SUPPORTED_MIME_TYPES = ['application/pdf']

export interface PdfPreprocessorConfig {
	registry: PreprocessorRegistry
	logger: Logger
	fs: FileSystem
	process: ProcessRunner
	/** Holds the tools' input and output while they run; must not be a directory agent commands can write to. */
	tmpDir: string
}

export class PdfPreprocessor implements Preprocessor {
	readonly name = 'pdf'
	readonly supportedMimeTypes = SUPPORTED_MIME_TYPES

	private readonly registry: PreprocessorRegistry
	private readonly logger: Logger
	private readonly fs: FileSystem
	private readonly processRunner: ProcessRunner
	private readonly tmpDir: string

	constructor(config: PdfPreprocessorConfig) {
		this.registry = config.registry
		this.logger = config.logger
		this.fs = config.fs
		this.processRunner = config.process
		this.tmpDir = config.tmpDir
	}

	async process(
		source: UploadSource,
		_mimeType: string,
		ctx: PreprocessorContext,
	): Promise<Result<PreprocessorResult, Error>> {
		const localPath = requireLocalPath(source, this.name)
		if (!localPath.ok) return localPath
		const totalStart = Date.now()
		const signal = getPreprocessingSignal(ctx)
		throwIfPreprocessingAborted(signal)
		this.logger.info('PDF processing started', { filePath: localPath.value })

		const contentPathResult = await ctx.files.containedPath('content.md')
		if (!contentPathResult.ok) return Err(new Error('Failed to resolve content output path'))

		const imagesDirResult = await ctx.files.scoped('images').containedPath('')
		if (!imagesDirResult.ok) return Err(new Error('Failed to resolve images output path'))

		return withStaging({ fs: this.fs, process: this.processRunner, tmpDir: this.tmpDir }, source, localPath.value, (staging) => this.processStaged(staging, ctx, totalStart))
	}

	private async processStaged(staging: Staging, ctx: PreprocessorContext, totalStart: number): Promise<Result<PreprocessorResult, Error>> {
		const signal = getPreprocessingSignal(ctx)
		const filePath = staging.inputPath
		const imagesDir = join(staging.outputDir, 'images')
		await this.fs.mkdir(imagesDir)

		// Run text extraction and image extraction (with streaming classification)
		// in parallel. They share no state and don't block each other.
		const [textResult, images] = await Promise.all([
			this.extractText(filePath, join(staging.outputDir, 'content.md'), signal),
			this.extractAndClassifyImages(filePath, imagesDir, ctx),
		])
		if (signal.aborted) return Err(preprocessingAbortError(signal))
		await storeOutput(this.fs, staging, ctx.files)

		const markdown = textResult.ok ? textResult.value : ''

		const derivedPaths: string[] = ['content.md']
		const imageEntries: string[] = []
		for (const img of images) {
			derivedPaths.push(img.relativePath)
			imageEntries.push(`- ${img.relativePath} — ${img.description}`)
		}

		const manifestLines: string[] = ['Extracted files:']
		manifestLines.push(`- content.md (text, ${markdown.length} chars)`)
		manifestLines.push(...imageEntries)

		this.logger.info('PDF processing complete', {
			filePath,
			contentLength: markdown.length,
			imagesClassified: imageEntries.length,
			totalDurationMs: Date.now() - totalStart,
		})

		return Ok({
			extractedContent: manifestLines.join('\n'),
			derivedPaths,
		})
	}

	/**
	 * Extract plain text via pdftotext. Writes to content.md verbatim — no
	 * markdown structure to preserve, but the file extension stays .md for
	 * consistency with the markitdown pipeline (downstream consumers expect
	 * "content.md" in the upload directory).
	 *
	 * `-layout` preserves the original visual layout (columns, tables),
	 * which is what users typically expect when looking at PDFs.
	 */
	private async extractText(filePath: string, outputPath: string, signal: AbortSignal): Promise<Result<string, Error>> {
		const start = Date.now()
		try {
			await this.processRunner.execFile(
				'pdftotext',
				['-layout', filePath, outputPath],
				{ timeout: PDFTOTEXT_TIMEOUT_MS, maxBuffer: 50 * 1024 * 1024, signal },
			)
		} catch (error) {
			if (signal.aborted) return Err(preprocessingAbortError(signal))
			const message = error instanceof Error ? error.message : String(error)
			this.logger.warn('pdftotext failed', { filePath, durationMs: Date.now() - start, error: message })
			return Err(new Error(`pdftotext failed: ${message}`))
		}
		if (signal.aborted) return Err(preprocessingAbortError(signal))

		let text = ''
		try {
			text = await this.fs.readFile(outputPath, 'utf-8')
		} catch {
			// File missing — pdftotext succeeded but produced no output.
		}

		this.logger.info('pdftotext complete', {
			filePath,
			durationMs: Date.now() - start,
			contentLength: text.length,
		})

		return Ok(text)
	}

	/**
	 * Extract images via pdfimages and classify them as they appear on disk.
	 *
	 * pdfimages writes files atomically per image (open temp, write, rename
	 * to final name), so polling `readdir` is safe — we either see a name or
	 * we don't, never a half-written file.
	 *
	 * Streaming overlaps the extraction tail with the first classification
	 * batches. Hard cap of MAX_IMAGES applies across the *filtered* set: as
	 * soon as MAX_IMAGES images have passed the density filter, further
	 * candidates are stat-checked but not classified.
	 *
	 * `-all` keeps the embedded format (JPEG, JBIG2, JP2). We only classify
	 * those Anthropic vision accepts (PNG/JPEG/GIF/WebP); other formats are
	 * extracted to disk for reference but skipped at the classification step.
	 */
	private async extractAndClassifyImages(
		filePath: string,
		imagesDir: string,
		ctx: PreprocessorContext,
	): Promise<Array<{ relativePath: string; description: string }>> {
		const signal = getPreprocessingSignal(ctx)
		const extractStart = Date.now()
		const seen = new Set<string>()
		const acceptedQueue: Array<{ name: string; sizeBytes: number; width: number; height: number }> = []
		const classifyPromises: Array<Promise<{ relativePath: string; description: string } | null>> = []
		let stopAccepting = false
		let droppedByDensity = 0
		let skippedUnsupportedExt = 0

		// Active classification gate — caps in-flight vision calls.
		let active = 0
		const waiters: Array<() => void> = []
		const acquire = () => new Promise<void>(resolve => {
			if (active < CLASSIFY_CONCURRENCY) { active++; resolve() }
			else waiters.push(() => { active++; resolve() })
		})
		const release = () => {
			active--
			const next = waiters.shift()
			if (next) next()
		}

		const classifyOne = async (name: string): Promise<{ relativePath: string; description: string } | null> => {
			await acquire()
			try {
				if (signal.aborted) return null
				const mime = guessImageMime(name)
				const fullPath = `${imagesDir}/${name}`
				const imageStore = ctx.files.scoped('images')
				let description = mime

				const classifier = this.registry.getForMimeType(mime)
				const imageSource = classifier ? await fileUploadSource(this.fs, fullPath) : undefined
				if (classifier && imageSource?.ok) {
					const result = await classifier.process(imageSource.value, mime, {
						...ctx,
						filename: name,
						files: ctx.files.scoped(`images/${name}-meta`),
					})
					if (result.ok && result.value.extractedContent) {
						description = result.value.extractedContent
					}
				}

				return { relativePath: `images/${name}`, description }
			} finally {
				release()
			}
		}

		const inspectAndMaybeClassify = async (name: string) => {
			if (signal.aborted || seen.has(name) || stopAccepting) return
			seen.add(name)

			if (!IMAGE_EXT_RE.test(name)) {
				skippedUnsupportedExt++
				return
			}

			const fullPath = `${imagesDir}/${name}`
			let sizeBytes = 0
			try {
				sizeBytes = (await this.fs.stat(fullPath)).size
			} catch {
				return
			}

			const dims = await getImageDimensions(fullPath, this.processRunner, signal)
			if (signal.aborted) return
			const hasDims = dims !== null
			const passesFilter = hasDims
				? shouldClassifyImage({ width: dims.width, height: dims.height, sizeBytes })
				: sizeBytes >= MIN_IMAGE_PIXELS * MIN_IMAGE_DENSITY_BYTES_PER_PX // fall back to absolute byte floor

			if (!passesFilter) {
				droppedByDensity++
				return
			}

			// Pictures of one scan are inspected in parallel, so others may have filled the limit meanwhile.
			if (stopAccepting) return

			acceptedQueue.push({
				name,
				sizeBytes,
				width: dims?.width ?? 0,
				height: dims?.height ?? 0,
			})

			if (acceptedQueue.length >= MAX_IMAGES) {
				stopAccepting = true
			}

			classifyPromises.push(classifyOne(name))
		}

		// Run pdfimages and a parallel poll loop. The poll calls readdir
		// periodically and dispatches `inspectAndMaybeClassify` for newly
		// appeared files; doing it this way avoids fs.watch quirks (some
		// container filesystems don't deliver events).
		const pdfimagesPromise = this.processRunner.execFile(
			'pdfimages',
			['-all', filePath, `${imagesDir}/img`],
			{ timeout: PDFIMAGES_TIMEOUT_MS, maxBuffer: 1024 * 1024, signal },
		).then(() => true).catch((error) => {
			this.logger.warn('pdfimages failed (will classify any partial output)', {
				filePath,
				durationMs: Date.now() - extractStart,
				error: error instanceof Error ? error.message : String(error),
			})
			return false
		})

		let extractionDone = false
		const poll = async () => {
			while (!extractionDone && !signal.aborted) {
				await this.scanAndDispatch(imagesDir, inspectAndMaybeClassify)
				await sleep(STREAM_POLL_INTERVAL_MS, signal)
			}
			// Final sweep — pick up anything that landed between the last poll
			// and pdfimages exiting.
			if (!signal.aborted) {
				await this.scanAndDispatch(imagesDir, inspectAndMaybeClassify)
			}
		}

		const pollPromise = poll()

		const extractSucceeded = await pdfimagesPromise
		extractionDone = true
		await pollPromise

		this.logger.info(extractSucceeded ? 'pdfimages complete' : 'pdfimages failed (partial)', {
			filePath,
			durationMs: Date.now() - extractStart,
			filesEmitted: seen.size,
			passedFilter: acceptedQueue.length,
			droppedByDensity,
			skippedUnsupportedExt,
		})

		const classifyStart = Date.now()
		const settled = await Promise.all(classifyPromises)
		const images = settled.filter((r): r is { relativePath: string; description: string } => r !== null)

		this.logger.info('PDF image classification complete', {
			filePath,
			count: images.length,
			durationMs: Date.now() - classifyStart,
		})

		return images
	}

	private async scanAndDispatch(
		dir: string,
		handle: (name: string) => Promise<void>,
	): Promise<void> {
		let entries: string[]
		try {
			entries = await this.fs.readdir(dir)
		} catch {
			return
		}
		// Fire dispatches in parallel — `inspectAndMaybeClassify` is internally
		// idempotent for already-seen names.
		await Promise.all(entries.map(handle))
	}
}
