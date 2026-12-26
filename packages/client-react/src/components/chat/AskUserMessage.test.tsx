import { afterEach, expect, it } from 'bun:test'
import { ChatMessageId } from '@roj-ai/shared'
import { renderToStaticMarkup } from 'react-dom/server'

import { useSessionStore } from '../../stores/session-store.js'
import { AskUserMessage } from './AskUserMessage.js'

const initialState = useSessionStore.getInitialState()
const initialStatus = initialState.questionSubmitStatus

afterEach(() => {
	initialState.questionSubmitStatus = initialStatus
})

it('says under the answer the agent has that a later one was not sent', () => {
	const render = () =>
		renderToStaticMarkup(
			<AskUserMessage
				message={{ type: 'ask_user', questionId: ChatMessageId('m2'), question: 'Which colour?', inputType: { type: 'text' }, answered: true, answer: 'Blue', timestamp: 1 }}
			/>,
		)
	expect(render()).not.toContain('was not sent')

	// Rendering on a server reads the initial state of the store.
	initialState.questionSubmitStatus = new Map([['m2', 'conflict']])
	expect(render()).toContain('Blue')
	expect(render()).toContain('Your later one was not sent.')
})
