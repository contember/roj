import { Database } from '@kompjutr/do'
import { expect, test } from 'bun:test'
import { KompjutrSessionLog } from './session-log.js'
import { BunSqliteStorage } from './testing/storage.js'

test('an initial sequence SELECT failure is swallowed and the next append recovers', async () => {
	const storage = new BunSqliteStorage()
	const db = new Database(storage)
	const log = new KompjutrSessionLog(db)
	db.run('ALTER TABLE roj_session_log RENAME TO unavailable_log')

	expect(() => log.append('session-a', 'dropped')).not.toThrow()
	db.run('ALTER TABLE unavailable_log RENAME TO roj_session_log')
	log.append('session-a', 'recovered')

	expect(await log.read('session-a', 0)).toEqual({ lines: ['recovered'], offset: 1 })
	storage.close()
})

test('an INSERT failure invalidates the sequence cache before the next append', async () => {
	const storage = new BunSqliteStorage()
	const db = new Database(storage)
	const log = new KompjutrSessionLog(db)
	log.append('session-a', 'first')
	db.run('INSERT INTO roj_session_log (session_id, seq, line) VALUES (?, ?, ?)', 'session-a', 2, 'external')

	expect(() => log.append('session-a', 'collision')).not.toThrow()
	log.append('session-a', 'recovered')

	expect(await log.read('session-a', 0)).toEqual({ lines: ['first', 'external', 'recovered'], offset: 3 })
	storage.close()
})

test('keeps the logs of the fifty sessions written last', async () => {
	const storage = new BunSqliteStorage()
	const db = new Database(storage)
	const line = (second: number) => JSON.stringify({ timestamp: new Date(second * 1000).toISOString(), message: 'x' })
	const log = new KompjutrSessionLog(db)
	for (let session = 1; session <= 50; session++) log.append(`session-${session}`, line(session))
	// The oldest session is still in use, so the second oldest goes.
	log.append('session-1', line(60))
	log.append('session-51', line(61))

	const kept = []
	for (let session = 1; session <= 51; session++) if ((await log.read(`session-${session}`, 0)).lines.length > 0) kept.push(session)
	expect(kept).toHaveLength(50)
	expect(kept).not.toContain(2)
	storage.close()
})

test('a reader sees the new lines of a session whose old ones were dropped', async () => {
	const storage = new BunSqliteStorage()
	const line = (second: number) => JSON.stringify({ timestamp: new Date(second * 1000).toISOString(), message: 'x' })
	const log = new KompjutrSessionLog(new Database(storage))
	log.append('session-1', line(1))
	const { offset } = await log.read('session-1', 0)
	for (let session = 2; session <= 51; session++) log.append(`session-${session}`, line(session))
	expect((await log.read('session-1', 0)).lines).toEqual([])

	log.append('session-1', line(52))
	expect((await log.read('session-1', offset)).lines).toEqual([line(52)])
	// It takes the place of the oldest one again.
	expect((await log.read('session-2', 0)).lines).toEqual([])
	storage.close()
})
