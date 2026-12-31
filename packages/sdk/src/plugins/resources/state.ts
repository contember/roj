import z4 from 'zod/v4'
import { createEventsFactory } from '~/core/events/types'

export const resourceEvents = createEventsFactory({
	events: {
		resource_injected: z4.object({
			resourceId: z4.string(),
			slug: z4.string().optional(),
			name: z4.string().optional(),
			filename: z4.string(),
			mimeType: z4.string(),
			paths: z4.array(z4.string()),
			targetDir: z4.string().optional(),
			injectedAt: z4.number(),
		}),
	},
})

export type ResourceInjectedEvent = (typeof resourceEvents)['Events']['resource_injected']

export interface InjectedResource {
	resourceId: string
	slug?: string
	name?: string
	filename: string
	mimeType: string
	paths: string[]
	targetDir?: string
	injectedAt: number
}

export interface ResourcesState {
	resources: InjectedResource[]
}
