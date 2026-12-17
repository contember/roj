import type { AgentChatMessage } from '@roj-ai/shared'
import DOMPurify, { type Config } from 'dompurify'
import { Marked, type Token } from 'marked'
import { useMemo } from 'react'

const marked = new Marked({
	breaks: true,
	renderer: {
		// An image would load from a host the model picked (a tracking pixel from an injected document), so it renders as a link the user may open.
		image({ href, title, text, tokens, raw }) {
			const label: Token[] = text.trim() === '' ? [{ type: 'text', raw: href, text: href }] : tokens
			return this.link({ type: 'link', raw, href, title, text: text || href, tokens: label })
		},
		// Inside a link an image keeps only its alt text, so the link keeps its own target instead of nesting a link to the image.
		link(token) {
			const children = token.tokens.flatMap((child): Token[] => {
				if (child.type !== 'image') return [child]
				return child.text.trim() === '' ? [] : [{ type: 'text', raw: child.raw, text: child.text, tokens: child.tokens }]
			})
			token.tokens = children.length > 0 ? children : [{ type: 'text', raw: token.href, text: token.href }]
			// false hands the token, now without images, to marked's own link renderer.
			return false
		},
	},
})

// Only what marked emits for markdown: raw HTML in a message cannot add styles, classes, forms, embeds or images to the host page.
const SANITIZE_CONFIG: Config = {
	ALLOWED_TAGS: [
		'a', 'blockquote', 'br', 'code', 'del', 'em', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'input',
		'li', 'ol', 'p', 'pre', 'strong', 'table', 'tbody', 'td', 'th', 'thead', 'tr', 'ul',
	],
	// No src: nothing in a message loads a resource without a click.
	ALLOWED_ATTR: ['align', 'checked', 'disabled', 'href', 'start', 'title', 'type'],
	// Web links, mail and relative URLs; DOMPurify's default also lets through tel:, sms:, xmpp: and other app handlers.
	ALLOWED_URI_REGEXP: /^(?:https?:|mailto:|[^a-z]|[a-z+.-]+(?:[^a-z+.\-:]|$))/i,
	ALLOW_ARIA_ATTR: false,
	ALLOW_DATA_ATTR: false,
}

// A private instance, so the hook below does not change the host app's DOMPurify.
const purify = DOMPurify()
// Without a DOM the instance has no hook API (and sanitizes nothing; see renderMarkdown).
if (purify.isSupported) {
	// marked emits <input> only for task-list checkboxes; any other input (a password field) becomes one too.
	purify.addHook('afterSanitizeAttributes', (node) => {
		if (node.nodeName !== 'INPUT') return
		node.setAttribute('type', 'checkbox')
		node.setAttribute('disabled', '')
	})
	// marked puts href only on links.
	purify.addHook('uponSanitizeAttribute', (node, data) => {
		if (data.attrName === 'href' && node.nodeName !== 'A') data.keepAttr = false
	})
}

// Message content comes from the model or the user, so the HTML marked emits is untrusted.
// Without a DOM (server rendering) DOMPurify returns its input unchanged, so there the message renders as plain text.
function renderMarkdown(content: string): string | null {
	if (!purify.isSupported) return null
	return purify.sanitize(marked.parse(content, { async: false }), SANITIZE_CONFIG)
}

interface AgentMessageProps {
	message: AgentChatMessage
}

export function AgentMessage({ message }: AgentMessageProps) {
	const html = useMemo(() => renderMarkdown(message.content), [message.content])

	return (
		<div className="flex gap-3 pr-10">
			<div className="w-7 h-7 rounded-lg bg-gradient-to-br from-violet-100 to-blue-100 flex items-center justify-center shrink-0 mt-0.5">
				<svg className="w-3.5 h-3.5 text-violet-600" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
					<path strokeLinecap="round" strokeLinejoin="round" d="M9.813 15.904L9 18.75l-.813-2.846a4.5 4.5 0 00-3.09-3.09L2.25 12l2.846-.813a4.5 4.5 0 003.09-3.09L9 5.25l.813 2.846a4.5 4.5 0 003.09 3.09L15.75 12l-2.846.813a4.5 4.5 0 00-3.09 3.09zM18.259 8.715L18 9.75l-.259-1.035a3.375 3.375 0 00-2.455-2.456L14.25 6l1.036-.259a3.375 3.375 0 002.455-2.456L18 2.25l.259 1.035a3.375 3.375 0 002.455 2.456L21.75 6l-1.036.259a3.375 3.375 0 00-2.455 2.456z" />
				</svg>
			</div>
			<div className="min-w-0 flex-1">
				{html === null
					? <div className="prose-agent text-sm text-foreground/85 whitespace-pre-wrap">{message.content}</div>
					: (
						<div
							className="prose-agent text-sm text-foreground/85"
							// biome-ignore lint/security/noDangerouslySetInnerHtml: markdown output sanitized by DOMPurify
							dangerouslySetInnerHTML={{ __html: html }}
						/>
					)}
				<p className="text-[10px] text-muted-foreground/40 mt-2">
					{new Date(message.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
				</p>
			</div>
		</div>
	)
}
