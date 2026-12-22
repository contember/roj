/**
 * Hono context types and the services accessor.
 *
 * Kept out of app.ts on purpose. The route factories need `getServices` — a
 * runtime value, not just a type — while app.ts imports every route factory to
 * mount them. With both in app.ts the ESM module graph really does contain a
 * cycle (app -> routes/* -> app), not merely a type-shape artifact. This module
 * imports nothing from app.ts, so the graph stays acyclic.
 */

import type { PreprocessorRegistry } from '~/plugins/uploads/preprocessor.js'
import type { PluginProfile, Services } from '../../bootstrap.js'
import type { SessionManager } from '../../core/sessions/session-manager.js'
import type { ConnectionConfirmation } from '../adapter/connection-confirmation.js'

/**
 * Extended services with SessionManager for HTTP routes.
 */
export type AppServices = Services<PluginProfile> & {
	sessionRuntime: SessionManager
	/** Bearer token for authenticating HTTP requests. Optional - only used in worker mode. */
	agentToken?: string
	/** Confirms the agent's own WebSocket connections to the host. Optional - only used in worker mode, and only with `agentToken`. */
	connectionConfirmation?: ConnectionConfirmation
	/** File preprocessor registry for upload routes. Optional - only available when uploads plugin is configured. */
	preprocessorRegistry?: PreprocessorRegistry
}

/**
 * Environment type for Hono app with injected services.
 */
export type AppEnv = {
	Variables: {
		services: AppServices
	}
}

/**
 * Hono context type for routes.
 */
export type AppContext = import('hono').Context<AppEnv>

/**
 * Type-safe accessor for services from Hono context.
 * Guarantees services are present (set by middleware).
 */
export function getServices(c: AppContext): AppServices {
	return c.get('services')
}
