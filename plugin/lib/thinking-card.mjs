export function thinkingCardEnabled(cfg) {
  const feishu = cfg?.feishu
  return (feishu?.thinkingCard ?? feishu?.bot?.thinkingCard ?? true) !== false
}

export function thinkingCardArgs({ cfg, script, log, pid, kind, context, from = 0, resume = false, since = 0, automatic = false }) {
  const chat = cfg?.feishu?.bot?.chatId || cfg?.feishu?.bot?.openId
  if (!thinkingCardEnabled(cfg) || !chat || !log || !pid) return null
  return [
    script, '--log', log, '--pid', String(pid), '--chat', chat,
    '--kind', kind === 'away' ? 'away' : 'present',
    '--from', String(from),
    ...(context ? ['--context', context] : []),
    ...(resume ? ['--resume'] : []),
    ...(since ? ['--since', String(since)] : []),
    ...(automatic ? ['--auto'] : []),
  ]
}
