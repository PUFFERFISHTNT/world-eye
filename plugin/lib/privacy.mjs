/**
 * lib/privacy.mjs —— 公开之前先过这道闸
 * ============================================================================
 * 主人给了我账号的说话权（发评论 / 写专栏），条件是：**不泄露他的个人隐私**。
 * 所以凡是「要发到公开互联网上」的文字，一律先过 redact()：
 *   · 手机号 / 邮箱 / 身份证 / 银行卡 / 精确地址
 *   · 本机账号名、家目录、B站自己的 UID 和昵称
 *   · Cookie / token / 密钥（形状像就抹掉）
 * 命中就替换成 `***`，并把命中项记进日志 —— 不静默。
 * 另外 redact() **不是**判断"能不能发"，只是"发出去长什么样"；
 * 能不能发由 index.js 里 publish 的闸决定（默认只允许评论，专栏/视频默认关）。
 * ============================================================================
 */

export const DEFAULT_PATTERNS = [
  { name: '手机号', re: /(?<!\d)1[3-9]\d{9}(?!\d)/g, to: '[手机号已隐藏]' },
  { name: '邮箱', re: /[\w.+-]+@[\w-]+\.[\w.-]{2,}/g, to: '[邮箱已隐藏]' },
  { name: '身份证', re: /(?<!\d)\d{17}[\dXx](?!\d)/g, to: '[证件号已隐藏]' },
  { name: '银行卡', re: /(?<!\d)\d{16,19}(?!\d)/g, to: '[卡号已隐藏]' },
  { name: '私钥/令牌', re: /\b(sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|SESSDATA=[^;\s]+|bili_jct=[^;\s]+)/g, to: '[凭证已隐藏]' },
  // 2026-10-24（看「AI逃逸」后补）：其他常见云/平台令牌也别漏
  { name: '云凭证', re: /\b(AKIA[0-9A-Z]{12,}|ASIA[0-9A-Z]{12,}|xox[bpoas]-[A-Za-z0-9-]{10,}|hf_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{30,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g, to: '[凭证已隐藏]' },
  { name: '本机路径', re: /\/Users\/[A-Za-z0-9._-]+(?:\/[^\s，。；、）)]*)?/g, to: '[本机路径已隐藏]' },
  { name: '内网IP', re: /\b(?:10|127|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}(?:\.\d{1,3})?\b/g, to: '[内网地址已隐藏]' },
  // 2026-11-02：读 dsh-grow 的 19 条闸后补的两条。它按「凭据形态」判而不是按中文关键词，
  // 我们原来只认手机/证件/卡；验证码和微信号是发评论时最容易顺手带出去的两样。
  // 验证码只在有上下文时抹（裸的 6 位数可能只是年份/价格，不能乱杀）。
  { name: '验证码', re: /(?<=(?:验证码|校验码|动态码|确认码)\D{0,8})\d{4,8}(?!\d)/g, to: '[验证码已隐藏]' },
  { name: '微信号', re: /(?:微信|vx|VX|V信|wx)\s*[号:：]?\s*[A-Za-z][A-Za-z0-9_-]{5,19}/g, to: '[微信号已隐藏]' },
]

/**
 * @param text 要发出去的文字
 * @param opts.extra 额外要抹掉的字符串（比如主人 UID、他的昵称、他的常用目录）
 * @returns { text, hits:[{name,count}] }
 */
export function redact(text, opts = {}) {
  let out = String(text ?? '')
  const hits = []
  for (const p of DEFAULT_PATTERNS) {
    const n = (out.match(p.re) || []).length
    if (n) {
      out = out.replace(p.re, p.to)
      hits.push({ name: p.name, count: n })
    }
  }
  const extra = (opts.extra || []).map((s) => String(s || '').trim()).filter((s) => s.length >= 4)
  for (const s of extra) {
    if (!out.includes(s)) continue
    const n = out.split(s).length - 1
    out = out.split(s).join('[已隐藏]')
    hits.push({ name: `自定义:${s.slice(0, 2)}…`, count: n })
  }
  return { text: out, hits }
}
