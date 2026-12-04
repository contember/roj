import { afterAll, describe, expect, it } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** Packages behind the JS image resizer, which a bundle of the root entry must not reach. */
const IMAGE_CODEC_PACKAGE = /\/node_modules\/(pako|jpeg-js|fast-png)\//

const entryDir = await mkdtemp(join(tmpdir(), 'roj-root-entry-bundle-'))
afterAll(() => rm(entryDir, { recursive: true, force: true }))

/** Bundles a module importing `names` from `source`; returns the bundled codec modules. */
async function bundledCodecModules(source: string, names: string[]): Promise<string[]> {
	const entry = join(entryDir, `${names.join('-')}.ts`)
	await writeFile(entry, `import { ${names.join(', ')} } from ${JSON.stringify(source)}\nconsole.log(${names.join(', ')})\n`)
	const result = await Bun.build({ entrypoints: [entry], target: 'bun', metafile: true })
	if (!result.metafile) throw new Error('Bun.build returned no metafile')
	return Object.keys(result.metafile.inputs).filter(input => IMAGE_CODEC_PACKAGE.test(`/${input}`))
}

describe('root entry bundle', () => {
	it('reaches no image codec when a module imports schema values from the root', async () => {
		const codecs = await bundledCodecModules(join(import.meta.dir, 'index.ts'), ['ModelId', 'sessionOverridesPatchSchema'])

		expect(codecs).toEqual([])
	})

	it('reaches the image codecs from the image-resizer subpath', async () => {
		const codecs = await bundledCodecModules(join(import.meta.dir, 'image-resizer.ts'), ['JsImageResizer'])

		expect(codecs.some(input => input.includes('/pako/'))).toBe(true)
		expect(codecs.some(input => input.includes('/jpeg-js/'))).toBe(true)
	})
})
