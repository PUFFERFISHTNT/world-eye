// lib/day.mjs —— 「今天」按本机时区算（YYYY-MM-DD / YYYY-MM-DD HH:MM）
// 别拿 new Date().toISOString().slice(0,10) 当今天：那是 UTC 日期，
// 在东八区 00:00–08:00 会算成昨天，日记写错文件、自动长势读错 comms 的当天文件。
export function localDay(d = new Date()) {
  const x = d instanceof Date ? d : new Date(d)
  const p = (n) => String(n).padStart(2, '0')
  return `${x.getFullYear()}-${p(x.getMonth() + 1)}-${p(x.getDate())}`
}

export function localStamp(d = new Date()) {
  const x = d instanceof Date ? d : new Date(d)
  const p = (n) => String(n).padStart(2, '0')
  return `${localDay(x)} ${p(x.getHours())}:${p(x.getMinutes())}`
}
