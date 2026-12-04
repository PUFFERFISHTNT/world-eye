const wrapper = /^【潮信 App · 主人留言】\n请用 eye_tide_reply\(messageId: "([a-f0-9]{32})", text: 回复正文\) /

function envelope(message) {
  if (!Array.isArray(message?.content)) return ''
  const text = message.content.filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text).join('\n')
  if (!text || text.length > 64 * 1024) return ''
  if (message.role === 'user' && message.source?.kind === 'user') return text
  // A message arriving during eye_tide_wait is returned as a tool result. It
  // is still checked against the complete, verified original in the mailbox.
  if (message.role !== 'tool' && message.role !== 'toolResult') return ''
  try {
    const value = JSON.parse(text)
    return value?.ok === true && value.reason === 'message' && typeof value.text === 'string' ? value.text : ''
  } catch { return '' }
}

export function readTideRecallInput(messages, session, original, format) {
  // DSH passes only newly claimed inputs to pre-step. The wait result has
  // already been recorded on the same session's visible event surface.
  const candidates = (function* () {
    if (Array.isArray(messages)) yield* messages.slice(-32).reverse()
    for (const seq of (session?.surface?.nodes || []).slice(-96).reverse()) {
      const event = session.eventAt?.(seq)
      if (event?.type === 'tool/result') yield event.data?.message
      if (event?.type === 'user/message') yield event.data
    }
  })()
  for (const message of candidates) {
    const text = envelope(message)
    const id = wrapper.exec(text)?.[1]
    if (!id) continue
    const entry = original(id)
    if (!entry || format(entry) !== text) return null
    return { key: entry.id, query: entry.text.slice(0, 500) }
  }
  return null
}
