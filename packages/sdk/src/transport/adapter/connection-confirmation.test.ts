import { describe, expect, it } from 'bun:test'
import { ConnectionConfirmation } from './connection-confirmation.js'

describe('ConnectionConfirmation', () => {
	it('confirms an issued id once', () => {
		const confirmation = new ConnectionConfirmation()
		const id = confirmation.issue()

		expect(confirmation.confirm(id)).toBe(true)
		expect(confirmation.confirm(id)).toBe(false)
	})

	it('does not confirm an id it did not issue, and keeps the issued one valid', () => {
		const confirmation = new ConnectionConfirmation()
		expect(confirmation.confirm('')).toBe(false)

		const id = confirmation.issue()
		expect(confirmation.confirm(crypto.randomUUID())).toBe(false)
		expect(confirmation.confirm(id)).toBe(true)
	})

	it('confirms only the id of the latest connection', () => {
		const confirmation = new ConnectionConfirmation()
		const previous = confirmation.issue()
		const latest = confirmation.issue()

		expect(confirmation.confirm(previous)).toBe(false)
		expect(confirmation.confirm(latest)).toBe(true)
	})

	it('confirms nothing once the attempt is over', () => {
		const confirmation = new ConnectionConfirmation()
		const id = confirmation.issue()
		confirmation.clear()

		expect(confirmation.confirm(id)).toBe(false)
	})
})
