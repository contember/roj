import { afterEach, describe, expect, setSystemTime, test } from 'bun:test'
import { createAlarmScheduler } from './alarm-scheduler.js'
import { MemoryAlarmStorage } from './testing.js'

const T0 = Date.parse('2026-10-12T10:00:00Z')

afterEach(() => setSystemTime())

describe('alarm scheduler', () => {
	test('arms the earliest wake and moves the alarm as wakes come and go', async () => {
		setSystemTime(T0)
		const storage = new MemoryAlarmStorage()
		const scheduler = createAlarmScheduler({ storage })

		await scheduler.wake('a', 5_000)
		await scheduler.wake('b', 1_000)
		await scheduler.flush()
		expect(storage.alarm).toBe(T0 + 1_000)

		await scheduler.cancel('b')
		await scheduler.flush()
		expect(storage.alarm).toBe(T0 + 5_000)

		await scheduler.cancel('a')
		await scheduler.flush()
		expect(storage.alarm).toBeNull()
	})

	test('delivers due wakes, keeps the rest armed, and survives a new isolate', async () => {
		setSystemTime(T0)
		const storage = new MemoryAlarmStorage()
		await createAlarmScheduler({ storage }).wake('due', 0)
		await createAlarmScheduler({ storage }).wake('later', 60_000)

		const delivered: string[] = []
		const scheduler = createAlarmScheduler({ storage })
		expect(await scheduler.deliverDue(async key => void delivered.push(key))).toEqual(['due'])

		expect(delivered).toEqual(['due'])
		expect(storage.alarm).toBe(T0 + 60_000)
		expect(scheduler.stats()).toMatchObject({ pending: 1, inFlight: 0 })
	})

	test('a delivery that never finishes is delivered again after the retry delay', async () => {
		setSystemTime(T0)
		const storage = new MemoryAlarmStorage()
		const first = createAlarmScheduler({ storage, inFlightRetryMs: 60_000 })
		await first.wake('turn', 0)

		// The isolate is evicted mid-delivery: the handler never returns.
		void first.deliverDue(() => new Promise<void>(() => {}))
		await first.flush()
		expect(storage.alarm).toBe(T0 + 60_000)

		setSystemTime(T0 + 60_000)
		const delivered: string[] = []
		const second = createAlarmScheduler({ storage, inFlightRetryMs: 60_000 })
		expect(second.stats()).toMatchObject({ pending: 0, inFlight: 1 })
		expect(await second.deliverDue(async key => void delivered.push(key))).toEqual(['turn'])

		expect(delivered).toEqual(['turn'])
		expect(second.stats()).toMatchObject({ pending: 0, inFlight: 0 })
		expect(storage.alarm).toBeNull()
	})

	test('a finished delivery clears its retry but keeps a wake the turn armed for itself', async () => {
		setSystemTime(T0)
		const storage = new MemoryAlarmStorage()
		const scheduler = createAlarmScheduler({ storage, inFlightRetryMs: 60_000 })
		await scheduler.wake('turn', 0)

		await scheduler.deliverDue(async key => {
			await scheduler.wake(key, 500)
		})
		await scheduler.flush()

		expect(scheduler.stats()).toMatchObject({ pending: 1, inFlight: 0 })
		expect(storage.alarm).toBe(T0 + 500)
	})

	test('a throwing delivery does not strand the other wakes, and is delivered again', async () => {
		setSystemTime(T0)
		const storage = new MemoryAlarmStorage()
		const scheduler = createAlarmScheduler({ storage, inFlightRetryMs: 60_000 })
		await scheduler.wake('a', 0)
		await scheduler.wake('b', 0)

		const delivered: string[] = []
		await scheduler.deliverDue(async key => {
			delivered.push(key)
			if (key === 'a') throw new Error('boom')
		})

		expect(delivered).toEqual(['a', 'b'])
		expect(scheduler.stats()).toMatchObject({ pending: 0, inFlight: 1 })
		expect(storage.alarm).toBe(T0 + 60_000)

		setSystemTime(T0 + 60_000)
		expect(await scheduler.deliverDue(async () => {})).toEqual(['a'])
		expect(scheduler.stats()).toMatchObject({ pending: 0, inFlight: 0 })
	})

	test('delivers due wakes concurrently, so a long turn does not hold up the others', async () => {
		setSystemTime(T0)
		const storage = new MemoryAlarmStorage()
		const scheduler = createAlarmScheduler({ storage })
		await scheduler.wake('long', 0)
		await scheduler.wake('short', 0)

		let finishLong = () => {}
		const finished: string[] = []
		const draining = scheduler.deliverDue(async key => {
			if (key === 'long') await new Promise<void>(resolve => (finishLong = resolve))
			finished.push(key)
		})
		await Bun.sleep(0)

		expect(finished).toEqual(['short'])
		finishLong()
		await draining
		expect(finished).toEqual(['short', 'long'])
	})

	test('delivers a wake armed while a long turn runs, and the next one of a key only when its last has ended', async () => {
		setSystemTime(T0)
		const storage = new MemoryAlarmStorage()
		const scheduler = createAlarmScheduler({ storage })
		await scheduler.wake('long', 0)

		let finishLong = () => {}
		const started: string[] = []
		const draining = scheduler.deliverDue(async key => {
			started.push(key)
			if (key === 'long' && started.length === 1) await new Promise<void>(resolve => (finishLong = resolve))
		})
		await Bun.sleep(0)

		await scheduler.wake('message', 0)
		await scheduler.wake('long', 0)
		await Bun.sleep(5)
		expect(started).toEqual(['long', 'message'])
		expect(scheduler.stats()).toMatchObject({ pending: 1, inFlight: 1 })

		finishLong()
		expect(await draining).toEqual(['long', 'message'])
		await scheduler.flush()
		// No other turn runs any more, so the alarm delivers it.
		expect(scheduler.stats()).toMatchObject({ pending: 1, inFlight: 0 })
		expect(storage.alarm).toBe(T0)
	})

	test('delivers a wake armed earlier for a time that comes while a long turn runs', async () => {
		const scheduler = createAlarmScheduler({ storage: new MemoryAlarmStorage() })
		await scheduler.wake('long', 0)
		await scheduler.wake('soon', 40)

		let finishLong = () => {}
		const started: string[] = []
		const draining = scheduler.deliverDue(async key => {
			started.push(key)
			if (key === 'long') await new Promise<void>(resolve => (finishLong = resolve))
		})
		await Bun.sleep(80)
		expect(started).toEqual(['long', 'soon'])
		finishLong()
		await draining
	})

	test('leaves a wake to the next alarm once the drain has run for five minutes', async () => {
		setSystemTime(T0)
		const storage = new MemoryAlarmStorage()
		const scheduler = createAlarmScheduler({ storage })
		await scheduler.wake('long', 0)

		let finishLong = () => {}
		const draining = scheduler.deliverDue(() => new Promise<void>(resolve => (finishLong = resolve)))
		await Bun.sleep(0)
		setSystemTime(T0 + 5 * 60_000)
		await scheduler.wake('late', 0)
		await Bun.sleep(5)
		finishLong()

		expect(await draining).toEqual(['long'])
		expect(storage.alarm).toBe(T0 + 5 * 60_000)
	})

	test('arming and cancelling do not wait for the slot', async () => {
		const storage = new MemoryAlarmStorage()
		const scheduler = createAlarmScheduler({
			storage: { kv: storage.kv, setAlarm: () => new Promise(() => {}), deleteAlarm: () => new Promise(() => {}) },
		})
		const armed = (async () => {
			await scheduler.wake('a', 0)
			await scheduler.wake('b', 0)
			await scheduler.cancel('a')
			return 'done'
		})()
		expect(await Promise.race([armed, Bun.sleep(50).then(() => 'blocked')])).toBe('done')
		expect(scheduler.stats().pending).toBe(1)
	})

	test('flush writes the slot again after a failed write, and throws when that fails too', async () => {
		setSystemTime(T0)
		const storage = new MemoryAlarmStorage()
		let failures = 1
		const flaky = {
			kv: storage.kv,
			setAlarm: async (at: number) => {
				if (failures-- > 0) throw new Error('slot unavailable')
				await storage.setAlarm(at)
			},
			deleteAlarm: () => storage.deleteAlarm(),
		}
		const scheduler = createAlarmScheduler({ storage: flaky })

		await scheduler.wake('a', 1_000)
		await scheduler.flush()
		expect(storage.alarm).toBe(T0 + 1_000)

		failures = 2
		await scheduler.wake('b', 500)
		await expect(scheduler.flush()).rejects.toThrow('slot unavailable')
	})

	test('flush writes the slot again when the write could not be made durable', async () => {
		setSystemTime(T0)
		const storage = new MemoryAlarmStorage()
		let failures = 1
		const flaky = {
			kv: storage.kv,
			setAlarm: (at: number) => storage.setAlarm(at),
			deleteAlarm: () => storage.deleteAlarm(),
			sync: async () => {
				if (failures-- <= 0) return
				await storage.deleteAlarm()
				throw new Error('not durable')
			},
		}
		const scheduler = createAlarmScheduler({ storage: flaky })

		await scheduler.wake('a', 1_000)
		await scheduler.flush()
		expect(storage.alarm).toBe(T0 + 1_000)

		failures = 2
		await scheduler.wake('b', 500)
		await expect(scheduler.flush()).rejects.toThrow('not durable')
	})

	test('ends the drain when a handler throws before it returns a promise', async () => {
		const scheduler = createAlarmScheduler({ storage: new MemoryAlarmStorage() })
		await scheduler.wake('a', 0)
		const drain = scheduler.deliverDue(() => {
			throw new Error('failed at once')
		})
		expect(await Promise.race([drain, Bun.sleep(1_000).then(() => 'still running')])).toEqual(['a'])
		expect(scheduler.stats()).toMatchObject({ pending: 0, inFlight: 1 })
	})

	test('delivers a retry left by another isolate that comes due during a long delivery', async () => {
		const storage = new MemoryAlarmStorage()
		const evicted = createAlarmScheduler({ storage, inFlightRetryMs: 60 })
		await evicted.wake('lost', 0)
		void evicted.deliverDue(() => new Promise<void>(() => {}))
		await evicted.flush()

		const scheduler = createAlarmScheduler({ storage })
		await scheduler.wake('long', 0)
		const lostDelivered = Promise.withResolvers<string>()
		const drain = scheduler.deliverDue(async key => {
			if (key === 'lost') lostDelivered.resolve('delivered')
			else await Promise.race([lostDelivered.promise, Bun.sleep(1_500)])
		})
		expect(await Promise.race([lostDelivered.promise, Bun.sleep(1_000).then(() => 'waiting')])).toBe('delivered')
		await drain
	})

	test('ignores wakes and cancels while suspended', async () => {
		setSystemTime(T0)
		const storage = new MemoryAlarmStorage()
		const scheduler = createAlarmScheduler({ storage })
		await scheduler.wake('kept', 1_000)

		await scheduler.suspend(async () => {
			await scheduler.cancel('kept')
			await scheduler.wake('dropped', 0)
		})

		expect(scheduler.stats().pending).toBe(1)
		expect(storage.alarm).toBe(T0 + 1_000)
	})
})
