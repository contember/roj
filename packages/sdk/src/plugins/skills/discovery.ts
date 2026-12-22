/**
 * Skill Discovery - Scans directories for SKILL.md files and parses frontmatter.
 *
 * Skills are discovered at preset load time. The system scans configured
 * source directories for subdirectories containing SKILL.md files.
 *
 * Expected directory structure:
 *   /skills/
 *     research/
 *       SKILL.md
 *     code-review/
 *       SKILL.md
 *
 * SKILL.md format:
 *   ---
 *   name: research
 *   description: Structured research workflow
 *   ---
 *   # Research Skill
 *   ...
 */

import * as path from 'node:path'
import { isUnder } from '~/core/file-store/containment.js'
import { readTextFilesOrUndefined } from '~/lib/utils/fs-batch.js'
import type { Result } from '~/lib/utils/result.js'
import { Err, Ok } from '~/lib/utils/result.js'
import { confineFs, type Dirent, type FileSystem } from '~/platform/fs.js'
import type { SkillMetadata } from '~/plugins/skills/schema.js'
import { SkillId } from '~/plugins/skills/schema.js'

// ============================================================================
// Types
// ============================================================================

export interface SkillDiscoveryError {
	type: 'discovery_error'
	message: string
	path?: string
}

export interface FrontmatterParseError {
	type: 'frontmatter_error'
	message: string
}

export interface ParsedFrontmatter {
	name: string
	description: string
}

export interface ParsedSkillFile {
	frontmatter: ParsedFrontmatter
	content: string
}

// ============================================================================
// Frontmatter Parsing
// ============================================================================

/**
 * Parse YAML frontmatter from a SKILL.md file content.
 * Returns the parsed name and description fields.
 *
 * Expected format:
 * ```
 * ---
 * name: skill-name
 * description: Short description
 * ---
 * # Content follows...
 * ```
 */
export function parseSkillFrontmatter(
	content: string,
): Result<ParsedFrontmatter, FrontmatterParseError> {
	// Check for frontmatter delimiters
	if (!content.startsWith('---')) {
		return Err({
			type: 'frontmatter_error',
			message: 'SKILL.md must start with --- frontmatter delimiter',
		})
	}

	// Find the closing delimiter
	const endIndex = content.indexOf('---', 3)
	if (endIndex === -1) {
		return Err({
			type: 'frontmatter_error',
			message: 'Missing closing --- frontmatter delimiter',
		})
	}

	const frontmatterBlock = content.slice(3, endIndex).trim()

	// Simple YAML parsing for name and description fields
	// Format: "key: value" on each line
	const lines = frontmatterBlock.split('\n')
	let name: string | undefined
	let description: string | undefined

	for (const line of lines) {
		const trimmed = line.trim()
		if (!trimmed || trimmed.startsWith('#')) continue

		const colonIndex = trimmed.indexOf(':')
		if (colonIndex === -1) continue

		const key = trimmed.slice(0, colonIndex).trim()
		let value = trimmed.slice(colonIndex + 1).trim()

		// Remove surrounding quotes if present
		if (
			(value.startsWith('"') && value.endsWith('"'))
			|| (value.startsWith("'") && value.endsWith("'"))
		) {
			value = value.slice(1, -1)
		}

		if (key === 'name') {
			name = value
		} else if (key === 'description') {
			description = value
		}
	}

	if (!name) {
		return Err({
			type: 'frontmatter_error',
			message: 'Missing required "name" field in frontmatter',
		})
	}

	if (!description) {
		return Err({
			type: 'frontmatter_error',
			message: 'Missing required "description" field in frontmatter',
		})
	}

	return Ok({ name, description })
}

/**
 * Parse a SKILL.md file, extracting frontmatter and content separately.
 */
export function parseSkillFile(
	fileContent: string,
): Result<ParsedSkillFile, FrontmatterParseError> {
	const frontmatterResult = parseSkillFrontmatter(fileContent)
	if (!frontmatterResult.ok) {
		return frontmatterResult
	}

	// Extract content after frontmatter
	const endIndex = fileContent.indexOf('---', 3)
	const content = fileContent.slice(endIndex + 3).trim()

	return Ok({
		frontmatter: frontmatterResult.value,
		content,
	})
}

// ============================================================================
// Skill Discovery
// ============================================================================

/**
 * The file system to read a skill with. In a directory agent commands can write to, a link must not lead out of
 * those directories; elsewhere the host's own layout decides.
 */
export async function skillFileSystem(fs: FileSystem, skillPath: string, agentDirs: readonly string[]): Promise<FileSystem> {
	return await isInAgentDirectory(fs, skillPath, path.dirname(skillPath), agentDirs) ? confineFs(fs, agentDirs) : fs
}

/** Also when `target` has a name elsewhere that leads there: `dir` is the part of its path the host may have linked. */
async function isInAgentDirectory(fs: FileSystem, target: string, dir: string, agentDirs: readonly string[]): Promise<boolean> {
	if (agentDirs.some((agentDir) => isUnder(path.resolve(agentDir), path.resolve(target)))) return true
	const realDir = await realPathOf(fs, dir)
	const realTarget = path.join(realDir, path.relative(dir, target))
	for (const agentDir of agentDirs) if (isUnder(await realPathOf(fs, agentDir), realTarget)) return true
	return false
}

async function realPathOf(fs: FileSystem, dir: string): Promise<string> {
	return await fs.realpath(dir).catch(() => path.resolve(dir))
}

/**
 * Discover skills from configured source directories.
 * Scans each source directory for subdirectories containing SKILL.md files.
 * `agentDirs` are the directories agent commands can write to.
 */
export async function discoverSkills(
	hostFs: FileSystem,
	sources: string[],
	basePath: string,
	agentDirs: readonly string[] = [],
): Promise<Result<SkillMetadata[], SkillDiscoveryError>> {
	const skills: SkillMetadata[] = []
	const seenIds = new Set<string>()

	for (const source of sources) {
		// Resolve source path (relative to basePath or absolute)
		const sourcePath = path.isAbsolute(source)
			? source
			: path.resolve(basePath, source)
		const agentSource = await isInAgentDirectory(hostFs, sourcePath, sourcePath, agentDirs)
		const fs = agentSource ? confineFs(hostFs, agentDirs) : hostFs

		let entries: Dirent[]
		try {
			// Skip non-existent directories (not an error)
			if (!(await fs.exists(sourcePath))) continue

			const stat = await fs.stat(sourcePath)
			if (!stat.isDirectory()) {
				if (agentSource) throw new Error(`not a directory: ${sourcePath}`)
				return Err({
					type: 'discovery_error',
					message: `Skills source is not a directory`,
					path: sourcePath,
				})
			}

			// Scan for subdirectories containing SKILL.md
			entries = await fs.readdir(sourcePath, { withFileTypes: true })
		} catch (error) {
			// Agent commands can cause this, so it must not keep the session from opening.
			console.warn(`[skills] Skipping a source that cannot be read: ${error instanceof Error ? error.message : String(error)}`)
			continue
		}

		// One read for every candidate, and no separate probe: a directory with no
		// SKILL.md comes back with nothing rather than being asked about twice.
		const candidates = entries
			.filter((entry) => entry.isDirectory())
			.map((entry) => path.join(sourcePath, entry.name, 'SKILL.md'))
		// Judged one by one: a source outside the agent's directories can still contain one of them.
		const agentFiles = new Set<string>()
		for (const file of candidates) if (await isInAgentDirectory(hostFs, file, sourcePath, agentDirs)) agentFiles.add(file)
		const contents = new Map<string, string | undefined>()
		for (const [reader, confined] of [[hostFs, false], [confineFs(hostFs, agentDirs), true]] as const) {
			const files = candidates.filter((file) => agentFiles.has(file) === confined)
			if (files.length === 0) continue
			const read = await readTextFilesOrUndefined(reader, files)
			for (const [index, file] of files.entries()) contents.set(file, read[index])
		}

		for (const skillFile of candidates) {
			const content = contents.get(skillFile)
			if (content === undefined) continue

			const parseResult = parseSkillFrontmatter(content)

			if (!parseResult.ok) {
				return Err({
					type: 'discovery_error',
					message: `Failed to parse ${skillFile}: ${parseResult.error.message}`,
					path: skillFile,
				})
			}

			const { name, description } = parseResult.value
			const id = SkillId(name)

			// Check for duplicate skill IDs
			if (seenIds.has(id)) {
				return Err({
					type: 'discovery_error',
					message: `Duplicate skill ID: ${id}`,
					path: skillFile,
				})
			}
			seenIds.add(id)

			skills.push({
				source: 'file',
				id,
				name,
				description,
				sourcePath: skillFile,
			})
		}
	}

	return Ok(skills)
}

/**
 * Load the full content of a skill file (without frontmatter).
 */
export async function loadSkillContent(
	fs: FileSystem,
	skillPath: string,
): Promise<Result<string, SkillDiscoveryError>> {
	let content: string
	try {
		if (!(await fs.exists(skillPath))) {
			return Err({
				type: 'discovery_error',
				message: 'Skill file not found',
				path: skillPath,
			})
		}
		content = await fs.readFile(skillPath, 'utf-8')
	} catch {
		return Err({
			type: 'discovery_error',
			message: 'Skill file cannot be read',
			path: skillPath,
		})
	}
	const parseResult = parseSkillFile(content)

	if (!parseResult.ok) {
		return Err({
			type: 'discovery_error',
			message: parseResult.error.message,
			path: skillPath,
		})
	}

	return Ok(parseResult.value.content)
}
