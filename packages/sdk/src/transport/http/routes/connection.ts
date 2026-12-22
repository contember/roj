/**
 * Connection confirmation route
 *
 * POST /connections/confirm `{ connectionId }` → `{ confirmed }`
 */

import { Hono } from 'hono'
import z from 'zod/v4'
import type { ConnectionConfirmation } from '../../adapter/connection-confirmation.js'
import type { AppEnv } from '../context.js'

const confirmInputSchema = z.object({ connectionId: z.string() })

export function createConnectionRoutes(confirmation: ConnectionConfirmation): Hono<AppEnv> {
	const app = new Hono<AppEnv>()

	app.post('/confirm', async (c) => {
		const input = confirmInputSchema.safeParse(await c.req.json().catch(() => null))
		if (!input.success) {
			return c.json({ error: { type: 'validation_error', message: 'Expected { connectionId: string }' } }, 400)
		}
		return c.json({ confirmed: confirmation.confirm(input.data.connectionId) })
	})

	return app
}
