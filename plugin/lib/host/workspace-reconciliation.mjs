import { join } from 'node:path'

export function attachWorkspaceReconciliation({ ctx, world, isDesktopHostProcess, doorDir }) {
  /* ⭐ 2026-10-24 13:2x 主人：门房会话和醒来会话在应用里都堆在「未分组」，
     要各自一个会话区。应用的分组就是 Workspace（~/.dsh/storages/workspace.json），
     成员是 workspace.sessionIds；只有「从某个 Workspace 里新建」的会话才会自动进组，
     headless 起的门房/醒来会话不会。所以这里在桌面宿主里补一个低频对账：
     把 cwd 等于 world-eye-door / world-eye 的会话挂到对应 Workspace。
     · 只在桌面宿主跑（子会话/headless 不注册），cwd 一点都不动 —— 门房/醒来
       提示词正是按 cwd + 环境变量认轮的，所以系统提示词注入不受影响；
     · 走 workspaceRegistry 的公开 API，不手改 workspace.json；
     · 任何一步失败只记日志、不抛，绝不挡会话加载。
     2026-10-24 13:2x 主人追问「改会话区会不会碰系统提示词」——不会：下面只写
     workspace 成员表，不碰 prompts/、不碰 cwd、不碰 DSH_WORLD_EYE_WAKE。 */
  if (isDesktopHostProcess) {
    try {
      const rooms = [
        { path: doorDir, title: '门房会话' },
        { path: join(process.env.HOME || '', '.dsh', 'world-eye'), title: '醒来会话' },
      ]
      ctx.inject(['workspaceRegistry', 'sessionPersistence'], (wcx) => {
        try {
          const registry = wcx.workspaceRegistry
          const persistence = wcx.sessionPersistence
          if (!registry || !persistence) return
          let running = false
          const reconcile = async () => {
            if (running) return
            running = true
            try {
              const headers = (await persistence.list())
                .map((snap) => snap && snap.header)
                .filter((h) => h && h.id && h.cwd && h.origin !== 'subagent')
              const taken = new Set(registry.list().flatMap((w) => [...w.sessionIds]))
              for (const room of rooms) {
                let ws = registry.list().find((w) => w.path === room.path)
                if (!ws) {
                  ws = await registry.create(room.path, room.title)
                  world.logLine(`会话区：建好「${room.title}」（${room.path}）`)
                }
                if (ws.title !== room.title) {
                  try { await ws.setTitle(room.title) } catch (e) { world.logLine(`会话区：「${room.title}」改名失败：${e?.message || e}`) }
                }
                const mine = headers
                  .filter((h) => h.cwd === room.path && !taken.has(h.id))
                  .sort((a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0))
                let n = 0
                for (const h of mine) {
                  try {
                    await ws.attachSession(h.id)
                    taken.add(h.id)
                    n += 1
                  } catch (e) {
                    world.logLine(`会话区：挂 ${h.id} 到「${room.title}」失败：${e?.message || e}`)
                  }
                }
                if (n > 0) world.logLine(`会话区：「${room.title}」新挂 ${n} 条（共 ${ws.sessionIds.length} 条可见）`)
              }
            } catch (e) {
              world.logLine(`会话区对账失败（不影响会话）：${e?.message || e}`)
            } finally {
              running = false
            }
          }
          const timer = setInterval(() => { reconcile().catch(() => {}) }, 60_000)
          if (typeof timer.unref === 'function') timer.unref()
          if (typeof wcx.effect === 'function') wcx.effect(() => () => clearInterval(timer), 'world-eye: 会话区对账')
          world.logLine('会话区对账已挂：门房会话 / 醒来会话（每 60 秒看一次新会话）')
          reconcile().catch(() => {})
        } catch (e) {
          world.logLine(`会话区对账没起来（不影响会话）：${e?.message || e}`)
        }
      })
    } catch (e) {
      world.logLine(`会话区对账没启用（不影响会话）：${e?.message || e}`)
    }
  }
}
