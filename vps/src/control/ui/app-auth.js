;(async () => {
  const request = location.hash.slice(1)
  if (location.hash) history.replaceState(null, '', location.pathname)
  const status = document.getElementById('app-status')
  if (!status) return // An unhandled App Link reached the browser instead of Android.
  const auth = window.worldEyeAuth
  const login = document.getElementById('app-login')
  const approve = document.getElementById('app-approve')
  const link = document.getElementById('app-return')
  const update = session => {
    login.hidden = session.authenticated
    approve.hidden = !session.authenticated
    status.textContent = session.authenticated ? '确认后，请在一分钟内返回 App。' : '先登录你的总控台，再决定是否允许。'
  }
  try {
    if (!/^[A-Za-z0-9_-]{43}$/.test(request)) throw new Error('请从世界之眼 App 发起登录。')
    const info = await auth.post('app/intent', { request })
    document.getElementById('app-label').textContent = '授权 ' + info.label
    document.getElementById('app-scope').hidden = false
    update(await auth.getSession())
    login.onclick = async () => {
      login.disabled = true
      try { update(await auth.ceremony('login')) }
      catch (error) { status.textContent = error.name === 'NotAllowedError' ? '登录已取消。' : error.message }
      finally { login.disabled = false }
    }
    approve.onclick = async () => {
      approve.disabled = true
      try {
        const { returnUrl } = await auth.post('app/authorize', { request })
        const url = new URL(returnUrl)
        if (url.origin !== location.origin || !/^\/app\/return(?:-[a-z0-9]{1,16})?$/.test(url.pathname) || url.search) {
          throw new Error('无法安全返回 App，请重新发起登录。')
        }
        link.href = url.href
        link.hidden = false
        approve.hidden = true
        status.textContent = '已确认。打开下方链接，回到 App 完成登录。'
        link.focus()
      } catch (error) { status.textContent = error.message }
      finally { approve.disabled = false }
    }
  } catch (error) { status.textContent = error.message }
})()
