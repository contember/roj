import { afterEach, describe, expect, it, setSystemTime } from 'bun:test'
import z from 'zod/v4'
import { createEventsFactory } from './types.js'

afterEach(() => {
	setSystemTime()
})

const events = createEventsFactory({
	events: {
		stamped: z.object({ timestamp: z.number() }),
		plain: z.object({ text: z.string() }),
	},
})

describe('createEventsFactory', () => {
	it('keeps the time a caller passes for an event that declares one', () => {
		setSystemTime(new Date(2_000))
		expect(events.create('stamped', { timestamp: 1_999 }).timestamp).toBe(1_999)
	})

	it('stamps any other event with the current time', () => {
		setSystemTime(new Date(2_000))
		expect(events.create('plain', { text: 'hi' })).toMatchObject({ type: 'plain', text: 'hi', timestamp: 2_000 })
	})
})
