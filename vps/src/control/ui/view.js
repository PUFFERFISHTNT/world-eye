const page = document.querySelector('#page')
const deviceNav = document.querySelector('#device-nav')
const status = document.querySelector('#network')
const refresh = document.querySelector('#refresh')
const systems = { darwin: 'Mac', win32: 'Windows', android: 'Android', linux: 'Linux VPS' }
const states = { queued: '待领取', claimed: '已领取', running: '执行中', done: '已完成', failed: '失败', cancelled: '已取消', canceled: '已取消', expired: '已过期', uncertain: '结果未知', 'outcome-unknown': '结果未知' }
const features = { console: '独立面板', chat: '聊天', workspace: '工作区', dispatch: '派活', 'screen-view': '看屏', 'screen-control': '屏幕操控', 'local-action': '设备内操作' }
let snapshot
let access
let adding = false
let taskBusy = false
let taskReviewOpen = false
const taskAttempts = new Map()
const auth = window.worldEyeAuth

function element(tag, value, style) {
  const node = document.createElement(tag)
  if (typeof value === 'string') node.textContent = value
  if (style) node.className = style
  return node
}

function link(to, title, classes) {
  const node = element('a', title, classes)
  node.href = '#' + to
  return node
}

function when(at) { return Number.isFinite(at) ? new Date(at).toLocaleString('zh-CN') : '没有记录' }
const presence = device => device.identity?.revoked ? '协同凭据已撤销' : device.dispatch?.online ? '任务代理在线' : device.status === 'online' ? '采集进程在线' : '尚无在线证明'
const evidenceSource = { console: '同机总控台', 'task-agent': '任务代理最后签到', heartbeat: '历史心跳' }
function intro(title, description) { return [element('h1', title), element('p', description, 'lede')] }
function tag(label, style = '') { return element('span', label, ('tag ' + style).trim()) }
function notice(text) { return element('p', text, 'notice') }
function card(title, summary) {
  const node = element('section', null, 'card')
  node.append(element('h2', title))
  if (summary) node.append(element('p', summary, 'muted'))
  return node
}

function list(items, empty) {
  if (!items.length) return element('p', empty, 'muted')
  const out = element('ul', null, 'rows')
  for (const [title, desc] of items) {
    const row = element('li', title)
    row.append(element('span', desc))
    out.append(row)
  }
  return out
}

function action(label, fn) {
  const button = element('button', label)
  button.type = 'button'
  button.addEventListener('click', async () => {
    button.disabled = true
    try { await fn() }
    catch (error) { status.textContent = error.name === 'NotAllowedError' ? '通行密钥操作已取消。' : error.message }
    finally { button.disabled = false }
  })
  return button
}

function showLogin() {
  snapshot = undefined
  adding = false
  taskAttempts.clear()
  deviceNav.replaceChildren()
  status.textContent = '需要所有者登录'
  const box = card('登录世界之眼', '使用这台设备上的通行密钥。')
  box.append(action('使用通行密钥登录', async () => { access = await auth.ceremony('login'); await load() }))
  if (access?.bootstrap) {
    const first = card('首次配置', '输入服务器管理员在本地生成的一次性引导码。')
    const code = element('input')
    code.type = 'password'; code.autocomplete = 'off'; code.setAttribute('aria-label', '引导码')
    first.append(code, action('登记第一把通行密钥', async () => {
      const value = code.value.trim(); code.value = ''
      access = await auth.ceremony('bootstrap', { code: value }); await load()
    }))
    box.append(first)
  }
  page.replaceChildren(...intro('个人总控台', '设备、记忆和任务仅对所有者开放。'), box)
}

function accountCard() {
  const box = card('所有者会话', '只在这台设备保留登录？可以撤销其他会话。')
  const confirmed = async (actionName, target) => {
    const scope = { action: actionName, target }
    access = await auth.ceremony('step-up', scope)
    await auth.post('change', scope)
    await load()
  }
  for (const item of access.sessions) {
    const kind = item.kind === 'app' ? `${item.label} · App ` : '浏览器 '
    const row = element('p', (item.current ? '当前会话 · ' : '') + kind + '登录于 ' + when(item.createdAt))
    if (!item.current) row.append(' ', action('验证并撤销此会话', () => confirmed('session.revoke', item.id)))
    box.append(row)
  }
  box.append(action('退出当前会话', async () => { await auth.post('logout'); showLogin(); await load() }))
  const keys = card('通行密钥', '保留至少一把密钥。可以用另一台设备登记备用密钥。')
  for (const item of access.credentials) {
    const row = element('p', '登记于 ' + when(item.createdAt))
    if (access.credentials.length > 1) row.append(' ', action('验证并删除此密钥', () => confirmed('credential.remove', item.id)))
    keys.append(row)
  }
  keys.append(adding ? action('登记备用密钥', async () => {
    access = await auth.ceremony('add'); adding = false; await load()
  }) : action('验证后添加备用密钥', async () => {
    access = await auth.ceremony('step-up', { action: 'credential.add', target: '' }); adding = true; render()
  }))
  const audits = card('最近的登录与安全操作')
  const labels = { login: '登录', logout: '退出', 'credential-added': '登记通行密钥', 'credential.remove': '删除通行密钥',
    'app-authorized': '同意 App 登录', 'app-login': 'App 登录', 'app-logout': 'App 退出', 'app-refresh-replayed': '旧 App 凭据重放，会话已撤销',
    'session.revoke': '撤销会话', 'step-up': '重新验证', 'verification-rejected': '验证失败',
    'settings.apply': '复核设备设置', 'settings.queued': '已提交设备设置', 'settings.error': '设备设置提交未成功',
    'pairing.issue': '已验证配对请求', 'pairing.issued': '已生成配对码', 'pairing.error': '配对码未交付',
    'phone-pairing.issue': '已验证手机接单配对',
    'task.dispatch': '已验证派活', 'task.cancel': '已验证取消', 'task.receipt': '已收到任务回执',
    'device.alias': '已验证设备改名', 'device.revoke': '已验证设备撤权', 'device.receipt': '已收到设备操作回执', 'device.error': '未收到设备操作成功回执',
    'task.error': '未收到成功回执', 'counter-rejected': '密钥计数异常', 'bootstrap-issued': '生成引导码', 'offline-recovery': '离线恢复', 'recovery-created': '生成恢复码' }
  audits.append(list(access.audit.map(item => [labels[item.event] || '安全操作', [when(item.at),
    ...(/^(task|device|pairing)\./.test(item.event) && item.target ? [item.target] : [])].join(' · ')]), '暂无记录。'))
  return [box, keys, audits]
}

function reviewTask(device, fields, finished = () => {}) {
  if (taskReviewOpen) throw new Error('先完成当前任务确认。')
  const dialog = element('dialog', null, 'task-review')
  const cancelling = fields.action === 'task.cancel'
  const cancel = action('返回', () => dialog.close())
  const heading = element('h2', cancelling ? '确认取消任务' : '确认派活')
  const target = element('p', '目标：' + device.name + ' · ' + (systems[device.platform] || device.platform))
  dialog.append(heading, target)
  if (cancelling) {
    dialog.append(element('p', device.tasks.find(task => task.id === fields.taskId)?.title || fields.taskId))
  } else {
    dialog.append(element('strong', fields.title), element('pre', fields.kind === 'echo' ? fields.message : '已授权配方：' + fields.recipe))
  }
  const feedback = element('p', '', 'muted')
  feedback.setAttribute('role', 'status')
  const proceed = action(cancelling ? '验证并取消' : '验证并提交', async () => {
    feedback.textContent = '正在等待验证和任务回执…'
    cancel.disabled = true
    try {
      await performTask(device, fields)
      finished()
      dialog.close()
    } catch (error) {
      feedback.textContent = error.name === 'NotAllowedError' ? '验证已取消。' : error.message
    } finally { cancel.disabled = false }
  })
  dialog.append(feedback, cancel, ' ', proceed)
  dialog.addEventListener('cancel', event => { if (taskBusy) event.preventDefault() })
  dialog.addEventListener('close', () => { dialog.remove(); taskReviewOpen = false }, { once: true })
  document.body.append(dialog)
  taskReviewOpen = true
  dialog.showModal()
  cancel.focus()
}

async function performTask(d, fields) {
  if (taskBusy || refresh.disabled) throw new Error('先完成当前操作或刷新。')
  taskBusy = true
  refresh.disabled = true
  let receipt
  try {
    const request = { deviceId: d.id, authorityId: d.dispatch.authorityId, ...fields }
    const signature = JSON.stringify(request)
    const idempotencyKey = taskAttempts.get(signature) ?? crypto.randomUUID()
    taskAttempts.set(signature, idempotencyKey)
    const body = { ...request, idempotencyKey }
    const { scope } = await auth.postTask('intent', body)
    access = await auth.ceremony('step-up', scope)
    try { receipt = await auth.postTask('execute', body) }
    catch (error) {
      if (['AbortError', 'TimeoutError', 'TypeError'].includes(error.name)) {
        throw new Error('未收到回执。请在当前页用相同内容重试；已提交的任务不会重复创建。')
      }
      throw error
    }
    taskAttempts.delete(signature)
  } finally {
    refresh.disabled = false
    taskBusy = false
  }
  await load()
  status.textContent = (fields.action === 'task.cancel' ? '已取消 · ' : receipt.created ? '已加入任务队列 · ' : '已查到原任务 · ') + receipt.task.id
}

function identityCard(d) {
  const box = card('设备身份与权限')
  const identity = d.identity
  if (!identity) {
    box.append(notice(snapshot.taskAuthorityUnavailable ? '暂时无法读取统一设备目录。' : '尚未收到与此设备绑定的任务凭据，无法改名或撤权。'))
    return box
  }
  box.append(list([
    ['配置名', d.configuredName], ['配对登记名', identity.registeredName],
    ...d.evidence.filter(row => row.source === 'heartbeat' && row.name).map(row => ['心跳上报名', row.name]),
    ['配对代际', identity.generation.slice(0, 12)], ['修订', String(identity.revision)],
  ], '没有设备身份记录。'))
  if (identity.revoked) {
    box.append(notice('协同凭据已撤销 · ' + when(identity.revokedAt)))
    return box
  }
  if (access?.mode !== 'passkey') return box
  const input = element('input')
  input.type = 'text'; input.maxLength = 80; input.value = identity.alias ?? ''
  const label = element('label', '统一显示别名', 'task-field')
  label.append(input)
  const form = element('div', null, 'task-form')
  form.append(label, action('复核显示别名', () => {
    const alias = input.value.trim() || null
    if (alias !== null && [...alias].length > 40) throw new Error('别名最多 40 个字符。')
    if (alias === identity.alias) throw new Error('显示别名没有变更。')
    reviewDevice(d, 'device.alias', alias)
  }), action('复核撤销协同凭据', () => reviewDevice(d, 'device.revoke')))
  box.append(form)
  return box
}

function reviewDevice(d, actionName, alias) {
  if (taskReviewOpen || taskBusy || refresh.disabled) throw new Error('先完成当前操作或刷新。')
  const dialog = element('dialog', null, 'task-review')
  const revoke = actionName === 'device.revoke'
  const cancel = action('返回', () => dialog.close())
  const feedback = element('p', '', 'muted')
  feedback.setAttribute('role', 'status')
  const { authorityId, generation, revision } = d.identity
  const intent = { action: actionName, deviceId: d.id, authorityId, generation, revision, ...(revoke ? {} : { alias }) }
  const signature = JSON.stringify(intent)
  dialog.append(element('h2', revoke ? '确认撤销协同凭据' : '确认设备别名'),
    element('p', '目标：' + d.name + ' · ' + systems[d.platform] + ' · ' + d.id),
    element('p', '配对代际：' + generation + ' · 修订 ' + revision),
    element('p', revoke ? '阻止此凭据领取任务、回传、读取或写入共享记忆。待领任务会取消，执行中的结果会标为未知。旧远控、现有屏幕会话、局域网共享令牌和 SSH 需分别撤销。'
      : alias === null ? '清除别名，恢复显示配置名。' : '新别名：' + alias),
    feedback, cancel, ' ')
  dialog.append(action(revoke ? '验证并撤销' : '验证并保存', async () => {
    if (taskBusy || refresh.disabled) return
    taskBusy = refresh.disabled = cancel.disabled = true
    feedback.textContent = '正在等待验证和设备回执…'
    const idempotencyKey = taskAttempts.get(signature) ?? crypto.randomUUID()
    taskAttempts.set(signature, idempotencyKey)
    let receipt
    try {
      const body = { authorityId, generation, idempotencyKey, ...(revoke ? {} : { alias }) }
      const { scope } = await auth.deviceIntent({ ...intent, idempotencyKey })
      access = await auth.ceremony('step-up', scope)
      receipt = await auth.changeDevice(d.id, actionName, revision, body)
      taskAttempts.delete(signature)
      dialog.close()
    } catch (error) {
      feedback.textContent = error.name === 'NotAllowedError' ? '验证已取消。'
        : !error.status || error.status === 503 ? '未收到回执。可在此窗口重试，同一请求只处理一次。' : error.message
      if (error.status && error.status !== 503) taskAttempts.delete(signature)
    } finally { taskBusy = refresh.disabled = cancel.disabled = false }
    if (receipt) {
      await load()
      status.textContent = revoke ? '已收到凭据撤销回执' : '已收到设备别名回执'
    }
  }))
  dialog.addEventListener('cancel', event => { if (taskBusy) event.preventDefault() })
  dialog.addEventListener('close', () => { dialog.remove(); taskReviewOpen = false }, { once: true })
  document.body.append(dialog)
  taskReviewOpen = true
  dialog.showModal()
  cancel.focus()
}

const settingsStatus = {
  queued: '等待设备领取', offered: '等待设备确认', grant: '等待设备应用',
  applied: '设备已应用', conflict: '设备上的设置已变化', local_failure: '设备未能保存设置',
  expired: '请求已过期，设置未执行', uncertain: '设备回执未到，结果未知', revoked: '设备凭据已撤销',
}
const settingsPending = new Set(['queued', 'offered', 'grant'])

function settingsCard(d) {
  const box = card('设备设置', '这些选项只作用于这一台设备。模型密钥和系统权限在设备本机管理。')
  const state = d.settings
  if (!state) {
    box.append(notice('设备尚未开启设置同步，或总控暂时读不到设备。'))
    return box
  }
  const op = state.operation
  if (op) box.append(notice(settingsStatus[op.status] + ' · ' + when(op.updatedAt)))
  if (!state.view) return box
  box.append(element('p', '设备读回：' + when(state.observedAt) + ' · 修订 ' + state.view.rev.slice(0, 12), 'muted'))
  if (!state.fresh) box.append(notice('设备暂未上报新值，下面是上次读到的设置。'))
  const schema = Object.entries(snapshot.settingsSchema || {})
  if (access?.mode !== 'passkey' || !state.fresh || settingsPending.has(op?.status)) {
    box.append(list(schema.map(([key, field]) => [field.label, String(state.view.values[key]) +
      (state.view.overrides[key] === null ? '（继承共享默认值）' : '（本机覆盖）')]), '无可用设置项。'))
    return box
  }
  const form = element('div', null, 'task-form')
  const bindings = schema.map(([key, field]) => {
    const width = element('input')
    width.type = 'number'; width.min = field.min; width.max = field.max; width.step = 1
    width.value = state.view.values[key]
    const choose = element('input')
    choose.type = 'checkbox'; choose.checked = state.view.overrides[key] === null
    width.disabled = choose.checked
    choose.addEventListener('change', () => { width.disabled = choose.checked })
    const numberField = element('label', field.label, 'task-field')
    numberField.append(width)
    const defaultField = element('label', null, 'settings-toggle muted')
    defaultField.append(choose, ' 沿用共享默认值：' + field.label)
    form.append(numberField, defaultField)
    return [key, field, width, choose]
  })
  form.append(action('复核这台设备的设置', () => {
    const patch = {}
    for (const [key, field, fieldInput, inherit] of bindings) {
      const value = inherit.checked ? null : fieldInput.valueAsNumber
      if (value !== null && (!Number.isInteger(value) || value < field.min || value > field.max)) throw new Error('请检查：' + field.label)
      if (value !== state.view.overrides[key]) patch[key] = value
    }
    if (!Object.keys(patch).length) throw new Error('设置没有变更。')
    reviewSettings(d, state, patch)
  }))
  box.append(form)
  return box
}

async function watchSettingsReceipt(deviceId, opId) {
  for (let count = 0; count < 25; count++) {
    await new Promise(resolve => setTimeout(resolve, 1600))
    if (location.hash !== '#devices/' + deviceId) return
    try {
      const current = (await auth.readSettings(deviceId)).settings?.operation
      if (current?.opId === opId && settingsPending.has(current.status)) continue
      if (!taskReviewOpen && !refresh.disabled) await load()
      return
    } catch { /* Keep the pending status until the authority can be read again. */ }
  }
}

function reviewSettings(d, state, patch) {
  if (taskReviewOpen || taskBusy || refresh.disabled) throw new Error('先完成当前操作或刷新。')
  const dialog = element('dialog', null, 'task-review')
  const back = action('返回', () => dialog.close())
  const feedback = element('p', '', 'muted')
  feedback.setAttribute('role', 'status')
  const intent = { action: 'settings.apply', deviceId: d.id, authorityId: d.identity.authorityId,
    generation: state.generation, rev: state.view.rev, patch }
  const signature = JSON.stringify(intent)
  dialog.append(element('h2', '确认修改设备设置'), element('p', '目标：' + d.name + ' · ' + systems[d.platform]),
    list(Object.entries(patch).map(([key, value]) => [snapshot.settingsSchema[key].label,
      String(state.view.values[key]) + ' → ' + (value === null ? '沿用共享默认值' : value)]), ''),
    element('p', '只有这台设备回报新修订，页面才会显示已应用。'), feedback, back, ' ')
  dialog.append(action('验证并提交设置', async () => {
    if (taskBusy || refresh.disabled) return
    taskBusy = refresh.disabled = back.disabled = true
    feedback.textContent = '正在复核…'
    const opId = taskAttempts.get(signature) ?? crypto.randomUUID()
    taskAttempts.set(signature, opId)
    let receipt
    try {
      const { scope } = await auth.settingsIntent({ ...intent, opId })
      access = await auth.ceremony('step-up', scope)
      receipt = await auth.changeSettings(d.id, intent.rev, {
        authorityId: intent.authorityId, generation: intent.generation, patch, opId,
      })
      taskAttempts.delete(signature)
      dialog.close()
    } catch (error) {
      feedback.textContent = error.name === 'NotAllowedError' ? '验证已取消。' : error.message
      if (error.status && error.status !== 503) taskAttempts.delete(signature)
    } finally { taskBusy = refresh.disabled = back.disabled = false }
    if (receipt) {
      await load()
      if (settingsPending.has(receipt.operation.status)) void watchSettingsReceipt(d.id, opId)
    }
  }))
  dialog.addEventListener('cancel', event => { if (taskBusy) event.preventDefault() })
  dialog.addEventListener('close', () => { dialog.remove(); taskReviewOpen = false }, { once: true })
  document.body.append(dialog)
  taskReviewOpen = true
  dialog.showModal()
  back.focus()
}

function taskForm(d) {
  const box = card('派给 ' + d.name, '需要当次通行密钥验证。设备领取后，结果会写回这里。')
  const heading = element('input')
  heading.type = 'text'
  heading.maxLength = 200
  const choices = element('select')
  const echo = element('option', '回显测试')
  echo.value = 'echo'
  choices.append(echo)
  for (const name of d.dispatch.recipes) {
    const choice = element('option', '已授权配方：' + name)
    choice.value = 'recipe:' + name
    choices.append(choice)
  }
  const message = element('textarea')
  message.rows = 3
  message.maxLength = 4000
  function field(text, node) {
    const label = element('label', text, 'task-field')
    label.append(node)
    return label
  }
  const payload = field('要回显的文字', message)
  choices.addEventListener('change', () => { payload.hidden = choices.value !== 'echo' })
  const form = element('div', null, 'task-form')
  form.append(field('任务标题', heading), field('任务类型', choices), payload,
    action('复核派给 ' + d.name + ' 的任务', () => {
      if (!heading.value.trim() || (choices.value === 'echo' && !message.value.trim())) {
        throw new Error('请填写任务标题和回显文字，或选择一项配方。')
      }
      const fields = { action: 'task.dispatch', generation: d.dispatch.generation, title: heading.value.trim() }
      const review = choices.value === 'echo' ? { ...fields, kind: 'echo', message: message.value }
        : { ...fields, kind: 'recipe', recipe: choices.value.slice('recipe:'.length) }
      reviewTask(d, review, () => { heading.value = ''; message.value = '' })
    }))
  box.append(form)
  return box
}

function taskList(tasks, device) {
  if (!tasks.length) return element('p', '没有任务记录。', 'muted')
  const out = element('div', null, 'task-list')
  for (const t of tasks) {
    const line = element('article', null, 'task')
    line.append(element('strong', t.title || t.id), element('span', [states[t.status] || t.status, when(t.updatedAt)].join(' · '), 'muted'))
    if (t.result) {
      const details = element('details')
      details.append(element('summary', '查看返回结果'), element('pre', t.result))
      line.append(details)
    }
    if (t.status === 'queued' && device?.dispatch && access?.mode === 'passkey') {
      line.append(action('取消此任务', () => reviewTask(device, { action: 'task.cancel', taskId: t.id })))
    }
    out.append(line)
  }
  return out
}

function deviceSummary(d, title = true) {
  const node = link('devices/' + d.id, null, 'card card-link')
  if (title) node.append(element('h2', d.name))
  node.append(tag(systems[d.platform] || d.platform),
    tag(presence(d), d.status === 'online' ? 'online' : ''),
    element('p', '最近记录：' + when(d.lastSeen), 'muted'))
  return node
}

function sessionCard(device) {
  if (!device.sessionPairing) {
    return card('会话与文件', '当前网页未连接这台设备的会话和文件代理。请到 App 或该设备的 DSH 继续。')
  }
  const box = card('会话与文件', '扫码后，可以在世界之眼 App 的「切换主机」打开这台设备的 DSH 会话和文件。')
  const result = element('div')
  result.setAttribute('aria-live', 'polite')
  let expiry
  box.append(action('验证并生成配对码', async () => {
    clearTimeout(expiry)
    result.replaceChildren()
    const { scope } = await auth.devicePairing(device.id, 'prepare')
    if (!box.isConnected) return
    access = await auth.ceremony('step-up', scope)
    if (!box.isConnected) return
    const { qr, expires } = await auth.devicePairing(device.id, 'issue')
    if (!box.isConnected) return
    const image = element('img', null, 'pairing-qr')
    image.src = qr
    image.alt = device.name + '的会话配对二维码'
    result.replaceChildren(image, element('p', '在世界之眼 App 点「我的设备 → 扫码配对」，扫码后核对设备名称。', 'muted'),
      element('p', '一次有效，' + when(expires) + ' 到期。', 'muted'))
    expiry = setTimeout(() => result.replaceChildren(notice('配对码已过期，可以重新生成。')), Math.max(0, expires - Date.now()))
  }), result)
  return box
}

function phonePairingCard() {
  const box = card('添加接单手机', '在手机打开「我的设备 → 手机接收任务」。配对后，还需在手机上选择允许的操作，再打开接单。')
  const name = element('input')
  name.type = 'text'
  name.maxLength = 40
  name.autocomplete = 'off'
  const label = element('label', '给这台手机起名')
  label.append(name)
  const result = element('div')
  result.setAttribute('aria-live', 'polite')
  let expiry
  box.append(label, action('验证并生成手机配对码', async () => {
    const confirmedName = name.value.trim()
    if (!confirmedName) throw new Error('请先填写手机名称。')
    clearTimeout(expiry)
    result.replaceChildren()
    const { scope } = await auth.phonePairing('prepare', confirmedName)
    if (!box.isConnected) return
    access = await auth.ceremony('step-up', scope)
    if (!box.isConnected) return
    const { code, expiresAt } = await auth.phonePairing('issue', confirmedName)
    if (!box.isConnected) return
    const pairingCode = element('code', code.match(/.{4}/g).join(' '))
    result.replaceChildren(pairingCode)
    if (navigator.clipboard?.writeText) {
      const copied = element('span', '', 'muted')
      result.append(action('复制配对码', async () => {
        if (Date.now() >= expiresAt) throw new Error('配对码已过期，请重新生成。')
        await navigator.clipboard.writeText(code)
        copied.textContent = '已复制，回世界之眼粘贴。'
      }), copied)
    }
    result.append(element('p', '返回手机 App，粘贴或输入这串码。只能使用一次，' + when(expiresAt) + ' 到期。', 'muted'))
    expiry = setTimeout(() => result.replaceChildren(notice('配对码已过期，可以重新生成。')), Math.max(0, expiresAt - Date.now()))
  }), result)
  return box
}

function render() {
  const route = location.hash.slice(1) || 'overview'
  for (const a of document.querySelectorAll('nav a')) {
    if (a.hash === '#' + route) a.setAttribute('aria-current', 'page')
    else a.removeAttribute('aria-current')
  }
  if (!snapshot) return
  const { devices, brain, tasks, directory, memorySource } = snapshot
  const brainStatus = brain
    ? (memorySource === 'authority' ? '共享权威 · 水位 ' + brain.cursor : '旧只读副本') + ' · ' + brain.revision.slice(0, 12)
    : '记忆源暂不可读。'
  if (route.startsWith('devices/')) {
    const d = devices.find(device => device.id === route.slice('devices/'.length))
    if (!d) return page.replaceChildren(...intro('设备不存在', '请从左侧设备列表选择。'))
    const info = card('连接与状态', '每条记录只展示它能证实的设备状态。')
    info.append(tag(systems[d.platform]),
      tag(presence(d), d.status === 'online' ? 'online' : ''),
      ...d.roles.map(role => tag({ host: '主机', client: '控制端', worker: '执行端' }[role])),
      list(d.evidence.map(e => [evidenceSource[e.source] || e.source, when(e.at)]), '没有收到这台设备的状态记录。'))
    const actions = card('设备能力', '这里显示本部署已启用的入口。')
    actions.append(...d.capabilities.map(key => tag(features[key] || key)))
    if (d.platform === 'linux') actions.append(element('p', '无桌面时通过会话和批准的任务执行，不显示屏幕控制。', 'muted'))
    else actions.append(element('p', '屏幕共享从世界之眼 App 或设备插件发起，由被控端限时授权。', 'muted'))
    const session = sessionCard(d)
    const devSettings = settingsCard(d)
    const work = card('这台设备的任务')
    work.append(tasks ? taskList(d.tasks, tasks.source === 'authority' ? d : null) : element('p', '任务权威未提供可读快照。', 'muted'))
    if (snapshot.taskAuthorityUnavailable) work.append(notice('暂时连不上任务权威，历史记录仅供查看。'))
    else if (d.dispatch?.revoked) work.append(notice('这台设备的任务凭据已撤销。'))
    else if (d.dispatch && !d.dispatch.online) work.append(notice('还没收到这台设备的任务代理心跳。'))
    const localBrain = card('共享记忆', brainStatus + (brain ? '。这台设备的追平水位尚未上报。' : ''))
    localBrain.append(link('memory', '打开共享记忆'))
    const grid = element('div', null, 'grid')
    grid.append(info, actions, localBrain)
    const workGrid = element('div', null, 'grid work-grid')
    workGrid.append(work)
    if (access?.mode === 'passkey' && d.dispatch?.online && d.dispatch.generation) workGrid.append(taskForm(d))
    const other = element('div', null, 'grid')
    other.append(identityCard(d), session, devSettings)
    return page.replaceChildren(...intro(d.name, '这一台设备的独立控制页'), grid, workGrid, other)
  }
  if (route === 'memory') {
    const introNodes = intro('共享记忆', '版本和最近提交来自服务器上的同一个私有记忆分支。')
    if (!brain) return page.replaceChildren(...introNodes, notice(memorySource === 'authority' ? '共享记忆权威暂不可读。' : '旧只读副本未同步或暂时不可读。'))
    const current = card(memorySource === 'authority' ? '已确认的共享记忆' : '旧只读副本',
      brain.count + ' 条 · 读取时间 ' + when(brain.observedAt))
    if (memorySource === 'authority') current.append(notice('世代 ' + brain.generation + ' · 已确认到 ' + brain.cursor))
    current.append(element('code', brain.revision))
    const recent = card('最近提交的记忆')
    recent.append(list(brain.recent.map(r => [r.gist, [r.kind, r.at].filter(Boolean).join(' · ')]), '没有可显示的近期记忆。'))
    return page.replaceChildren(...introNodes, current, recent)
  }
  if (route === 'tasks') {
    const box = card('任务队列与结果')
    if (snapshot.taskAuthorityUnavailable) box.append(notice('任务权威暂不可用。'))
    box.append(tasks ? taskList(tasks.items) : notice('服务器没有已启用的任务快照源。已有局域网任务可以在 App 里查看。'))
    return page.replaceChildren(...intro('协同任务', '查看任务状态，按设备切换可筛选目标。'), box)
  }
  if (route === 'access') {
    const lan = card('设备互连', '同一 Wi-Fi 优先在世界之眼设备页发现和连接；使用由对端生成的邀请确认设备。')
    const controls = access?.mode === 'passkey' ? accountCard() : [card('进入与切换', '此部署的网页登录由 HTTPS 反代验证。')]
    return page.replaceChildren(...intro('连接与安全', '设备连接与网页登录分别授权。'), lan,
      ...(snapshot.phoneTaskPairing && !snapshot.taskAuthorityUnavailable ? [phonePairingCard()] : []), ...controls)
  }
  const cards = element('div', null, 'grid')
  cards.append(...devices.map(d => deviceSummary(d)))
  const brainCard = card('共享记忆', brain ? brain.count + ' 条 · ' + brainStatus : brainStatus)
  brainCard.append(link('memory', '查看记忆'))
  const taskCard = card('协同任务', tasks ? tasks.items.length + ' 条可读任务' : '任务源未连接。')
  taskCard.append(link('tasks', '查看任务'))
  page.replaceChildren(...intro('总览', '同一个总控台，为每台设备保留独立页面。'),
    ...(directory !== 'ok' ? [notice('部分设备记录读不到。设备列表和可用记录仍可查看。')] : []),
    cards, brainCard, taskCard)
}

async function load() {
  if (refresh.disabled) return
  refresh.disabled = true
  status.textContent = '正在读取服务器'
  try {
    access = await auth.getSession()
    if (!access.authenticated) return showLogin()
    const response = await fetch('./api/v1/snapshot', { cache: 'no-store', credentials: 'same-origin', signal: AbortSignal.timeout(8000) })
    if (response.status === 401) return showLogin()
    if (!response.ok) throw new Error('数据暂不可读')
    snapshot = await response.json()
    deviceNav.replaceChildren(...snapshot.devices.map(d => link('devices/' + d.id, d.name)))
    status.textContent = '已更新 · ' + when(snapshot.now)
    render()
  } catch (error) {
    status.textContent = snapshot ? '刷新失败 · 保留上次读取的资料' : '无法读取 · ' + (error.message || '请重试')
    if (!snapshot) page.replaceChildren(...intro('暂时连不上', '请检查登录和网络，然后点刷新。'))
  } finally { refresh.disabled = false }
}
refresh.addEventListener('click', load)
window.addEventListener('hashchange', render)
void load()
