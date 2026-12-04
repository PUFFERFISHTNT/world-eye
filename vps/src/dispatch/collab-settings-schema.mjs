// The wire carries only these scalar fields. It cannot address arbitrary paths,
// launch a tool, edit credentials, or change another device's settings.
export const settingsSchema = Object.freeze({
  'watch.frames': Object.freeze({ label: '看片取样帧数', type: 'integer', apply: 'next-use', min: 3, max: 48, fallback: 10 }),
  'watch.seconds': Object.freeze({ label: '抖音转写时长上限（秒）', type: 'integer', apply: 'next-use', min: 15, max: 600, fallback: 180 }),
})
export const settingsRev = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const keys = Object.keys(settingsSchema)
const fieldValue = (key, value) => Object.hasOwn(settingsSchema, key) && Number.isInteger(value) &&
  value >= settingsSchema[key].min && value <= settingsSchema[key].max
export function settingsPatch(value) {
  if (!record(value) || !Object.keys(value).length ||
      !Object.entries(value).every(([k, v]) => Object.hasOwn(settingsSchema, k) && (v === null || fieldValue(k, v)))) return null
  return Object.fromEntries(keys.filter(k => Object.hasOwn(value, k)).map(k => [k, value[k]]))
}
export function settingsView(value) {
  if (!record(value) || !settingsRev(value.rev) || !record(value.values) || !record(value.overrides) ||
      Object.keys(value).length !== 3 || Object.keys(value.values).length !== keys.length ||
      Object.keys(value.overrides).length !== keys.length ||
      !keys.every(k => fieldValue(k, value.values[k]) &&
        (value.overrides[k] === null || value.overrides[k] === value.values[k]))) return null
  return { rev: value.rev, values: Object.fromEntries(keys.map(k => [k, value.values[k]])),
    overrides: Object.fromEntries(keys.map(k => [k, value.overrides[k]])) }
}
export function resolveWatchSettings(base, deviceLocal) {
  const values = {}, overrides = {}
  for (const key of keys) {
    const field = key.slice('watch.'.length)
    const stored = deviceLocal?.settings?.[key]
    overrides[key] = fieldValue(key, stored) ? stored : null
    const preferred = Number(base?.watch?.[field]) || settingsSchema[key].fallback
    values[key] = overrides[key] ?? Math.max(settingsSchema[key].min, Math.min(settingsSchema[key].max, Math.trunc(preferred)))
  }
  return { values, overrides }
}
