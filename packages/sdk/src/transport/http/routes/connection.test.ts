import { expect, it } from 'bun:test'
import { createSessionManager } from '../../../bootstrap.js'
import { bootstrapForTesting } from '../../../testing/bootstrap-for-testing.js'
import { ConnectionConfirmation } from '../../adapter/connection-confirmation.js'
import { createApp } from '../app.js'

it('has no confirmation route without an agent token, because nothing would protect it', async () => {
	const services = bootstrapForTesting(undefined, [])
	const connectionConfirmation = new ConnectionConfirmation()
	const app = createApp({ ...services, sessionRuntime: createSessionManager(services), connectionConfirmation })

	const response = await app.request('/connections/confirm', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ connectionId: connectionConfirmation.issue() }),
	})

	expect(response.status).toBe(404)
})
