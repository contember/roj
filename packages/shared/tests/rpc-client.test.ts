import { afterEach, expect, it, spyOn } from 'bun:test'
import { RpcClient } from '../src/rpc/client.js'

const fetchSpy = spyOn(globalThis, 'fetch')
afterEach(() => {
	fetchSpy.mockRestore()
})

it('rejects a cancelled call with the reason, also when the answer has begun', async () => {
	const calling = new AbortController()
	// The headers are here, the body never ends.
	const body = new ReadableStream<Uint8Array>({
		start: (stream) => calling.signal.addEventListener('abort', () => stream.error(calling.signal.reason)),
	})
	fetchSpy.mockImplementation(async (_url, init) => {
		expect(init?.signal).toBe(calling.signal)
		return new Response(body)
	})
	const call = new RpcClient('https://agent.example.invalid').callUntyped('sessions.get', {}, { signal: calling.signal })
	await Bun.sleep(1)
	calling.abort(new Error('Not needed any more'))
	await expect(call).rejects.toThrow('Not needed any more')
})
