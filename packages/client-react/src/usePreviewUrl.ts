import { useEffect, useMemo } from 'react'
import { keepServiceStarted } from './stores/requested-services.js'
import { useSessionStore } from './stores/session-store.js'
import { buildPreviewUrl } from '@roj-ai/client/platform'

export interface UsePreviewUrlOptions {
	instanceId: string
	baseDomain: string
	/** Instance token appended as ?token= for auth */
	token?: string
	/** Service type to match (default: first available service) */
	serviceType?: string
	/** Platform URL for path-based preview fallback */
	platformUrl?: string
	/**
	 * Force path-based URL construction. Set when the platform doesn't route
	 * wildcard subdomains — primarily `@roj-ai/standalone-server` in local dev.
	 */
	pathBased?: boolean
}

/**
 * Derives a dev preview URL reactively from WebSocket service status updates.
 *
 * Returns `null` until a service with a `code` becomes available.
 * While the service named by `serviceType` is missing, asks the platform to start it,
 * a few times with growing pauses.
 *
 * @example
 * ```tsx
 * const previewUrl = usePreviewUrl({
 *   instanceId: '...',
 *   baseDomain: 'roj.example.com',
 *   token: instanceToken,
 *   serviceType: 'dev',
 * })
 *
 * if (previewUrl) {
 *   return <iframe src={previewUrl} />
 * }
 * ```
 */
export function usePreviewUrl(options: UsePreviewUrlOptions): string | null {
	const { instanceId, baseDomain, token, serviceType, platformUrl, pathBased } = options
	const services = useSessionStore((s) => s.services)
	const sessionId = useSessionStore((s) => s.sessionId)

	useEffect(() => {
		if (!sessionId || !serviceType) return
		return keepServiceStarted(instanceId, sessionId, serviceType)
	}, [sessionId, serviceType, instanceId])

	return useMemo(() => {
		// Find matching service
		let service: { code?: string } | undefined
		if (serviceType) {
			service = services.get(serviceType)
		} else {
			// First available service with a code
			for (const s of services.values()) {
				if (s.code) {
					service = s
					break
				}
			}
		}

		if (!service?.code) return null

		return buildPreviewUrl({ instanceId, code: service.code, baseDomain, token, platformUrl, pathBased })
	}, [instanceId, baseDomain, token, serviceType, platformUrl, pathBased, services])
}
