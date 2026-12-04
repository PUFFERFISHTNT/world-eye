// Browser-native WebAuthn; the owner console loads no third-party script.
(() => {
  const url = path => (location.pathname === '/app/authorize' ? '/auth/' : './auth/') + path
  const errors = {
    OWNER_LOGIN_REQUIRED: '会话已失效，请重新登录。', PASSKEY_REJECTED: '通行密钥验证失败。',
    STALE_CHALLENGE: '本次验证已过期，请重试。', LAST_PASSKEY: '请先添加一把备用密钥。',
    BOOTSTRAP_UNAVAILABLE: '引导码无效或已过期。', PASSKEY_RECHECK_REQUIRED: '本次操作需要重新验证。',
    BAD_TASK_REQUEST: '请检查任务标题和内容。', TARGET_NOT_READY: '目标设备未上线或未开放这项任务，请先刷新。',
    TARGET_REPLACED: '设备凭据已更换，请刷新后重新确认目标。', WRONG_AUTHORITY: '任务库已更换，请刷新后重新确认。',
    RECIPE_NOT_ALLOWED: '这台设备未授权这项配方。', TASK_ALREADY_STARTED: '任务已离开待领取队列，未取消。请刷新查看状态。',
    TASK_NOT_FOUND: '这台设备没有对应的任务。', DEVICE_NOT_AVAILABLE: '该设备未绑定任务代理或已撤销。',
    TASK_AUTHORITY_UNAVAILABLE: '未收到任务回执。请在当前页用相同内容重试；重复提交不会新建同一任务。',
    IDEMPOTENCY_CONFLICT: '此前已用同一请求标识提交不同内容，请刷新核对队列。',
    BAD_DEVICE_REQUEST: '别名须为 1 到 40 个可见字符。请检查设备资料后再试。',
    DEVICE_REVISION_REQUIRED: '这次操作缺少设备修订，请刷新后再试。',
    DEVICE_REVISION_CONFLICT: '设备资料已变更。请返回并刷新，再确认最新的设备资料。',
    DEVICE_REVOKED: '这台设备的协同凭据已撤销。',
    DEVICE_NOT_FOUND: '没有找到这台已配对的设备。',
    BAD_SETTINGS_REQUEST: '设置值超出允许范围，请检查后重试。',
    SETTINGS_REVISION_REQUIRED: '缺少设置修订，请刷新设备页。',
    SETTINGS_REVISION_CONFLICT: '设备设置已更新。请刷新并按新值复核。',
    SETTINGS_DEVICE_UNAVAILABLE: '设备未提供近期设置，暂时不能远程修改。',
    SETTINGS_BUSY: '这台设备还有一项设置修改待确认，请稍后刷新。',
    PASSKEY_ALREADY_KNOWN: '请选一个之前没有登记的通行密钥。',
    APP_REQUEST_EXPIRED: '这次手机登录已过期或已确认，请返回 App 重新开始。',
    PAIRING_UNAVAILABLE: '这台设备的跨网配对暂不可用，请稍后重试。',
    BAD_PHONE_PAIRING_REQUEST: '请给这台手机填一个 1 到 40 字的设备名。',
    PHONE_PAIRING_LIMIT: '已有多条未使用的配对码，请稍后再试。',
  }
  let session

  async function getSession() {
    const res = await fetch(url('session'), { credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout(8000) })
    if (!res.ok) throw new Error('无法读取登录状态。')
    session = await res.json()
    return session
  }

  async function postJson(path, body, { method = 'POST', revision } = {}) {
    const res = await fetch(path, { method, credentials: 'same-origin', cache: 'no-store',
      headers: { 'content-type': 'application/json', ...(session?.csrf ? { 'x-we-csrf': session.csrf } : {}),
        ...(revision === undefined ? {} : { 'if-match': '"' + revision + '"' }) },
      signal: AbortSignal.timeout(8000), body: JSON.stringify(body) })
    const result = await res.json().catch(() => null)
    if (!res.ok) throw Object.assign(new Error(errors[result?.error] || '总控台未能完成这次操作。'),
      { code: result?.error, status: res.status })
    return result
  }

  const post = (path, body = {}) => postJson(url(path), body)
  const postTask = (step, body) => postJson('./api/v1/tasks/' + step, body)
  const deviceIntent = body => postJson('./we/v1/device-intent', body)
  const changeDevice = (deviceId, action, revision, body) => postJson('./we/v1/devices/' + encodeURIComponent(deviceId), body,
    { method: action === 'device.revoke' ? 'DELETE' : 'PATCH', revision })
  const settingsPath = id => './we/v1/devices/' + encodeURIComponent(id) + '/settings'
  const settingsIntent = body => postJson('./we/v1/settings-intent', body)
  const devicePairing = (id, step) => postJson('./we/v1/devices/' + encodeURIComponent(id) + '/pairing', { step })
  const phonePairing = (step, label) => postJson('./we/v1/phone-pairing', { step, label })
  const changeSettings = (id, revision, body) => postJson(settingsPath(id), body, { method: 'PATCH', revision })
  async function readSettings(id) {
    const res = await fetch(settingsPath(id), { credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout(5000) })
    if (!res.ok) throw new Error('暂时读不到这台设备的设置。')
    return await res.json()
  }

  const unb64 = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0))
  const b64 = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  const descriptors = xs => xs?.map(item => ({ ...item, id: unb64(item.id) }))

  function readOptions(data, create) {
    const fn = create ? PublicKeyCredential.parseCreationOptionsFromJSON : PublicKeyCredential.parseRequestOptionsFromJSON
    if (typeof fn === 'function') return fn.call(PublicKeyCredential, data)
    const result = { ...data, challenge: unb64(data.challenge) }
    if (create) return { ...result, user: { ...data.user, id: unb64(data.user.id) }, excludeCredentials: descriptors(data.excludeCredentials) }
    return { ...result, allowCredentials: descriptors(data.allowCredentials) }
  }

  function wireCredential(credential, create) {
    if (credential.toJSON) return credential.toJSON()
    const r = credential.response
    return { id: credential.id, rawId: b64(credential.rawId), type: credential.type,
      clientExtensionResults: credential.getClientExtensionResults(),
      response: { clientDataJSON: b64(r.clientDataJSON), ...(create
        ? { attestationObject: b64(r.attestationObject), transports: r.getTransports?.() || [] }
        : { authenticatorData: b64(r.authenticatorData), signature: b64(r.signature), userHandle: r.userHandle ? b64(r.userHandle) : null }) } }
  }

  async function ceremony(mode, args = {}) {
    if (!window.PublicKeyCredential || !navigator.credentials) throw new Error('此浏览器不支持通行密钥，请用新版系统浏览器。')
    const { id, publicKey } = await post('passkey/options', { ...args, mode })
    const create = mode === 'add' || mode === 'bootstrap'
    const key = readOptions(publicKey, create)
    const credential = await (create ? navigator.credentials.create({ publicKey: key }) : navigator.credentials.get({ publicKey: key }))
    if (!credential) throw new Error('未收到通行密钥。')
    await post('passkey/finish', { id, response: wireCredential(credential, create) })
    return await getSession()
  }

  window.worldEyeAuth = { getSession, post, postTask, ceremony, deviceIntent, changeDevice,
    settingsIntent, changeSettings, readSettings, devicePairing, phonePairing }
})()
