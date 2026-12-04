/*
 * 世界之眼控制台 · 一级导航（IA）
 * ============================================================================
 * 2026-11-24 主人：「重构整个网页要求简洁而且易于操控，不像现在这么乱、很多没用的东西堆在一起」。
 * 施工方案 §2.1：二十个一级入口收成五个（概览 / 记忆 / 任务 / 设备 / 能力），设置单独放侧栏底部。
 *
 * 这个文件是导航的唯一真源：app.js 不再自己列 VIEWS，只读 window.WE_IA。
 * 它必须是老式脚本（index.html 里没有 bundler，app.js 也是老式脚本），所以挂在 window 上；
 * 但导出的都是纯数据 + 纯函数，test/unit/ia.test.mjs 在 node 里直接引它，查漏、查重、查默认页。
 *
 * 加一条新栏目：VIEWS 里加叶子 + 放进某个 GROUPS.items。
 * 漏放 → 单测报 orphan；放两次 → 单测报 duplicate。
 * ============================================================================
 */
(function (root) {
  'use strict'

  /* 叶子页面：id 就是 location.hash 那一段，改 id 等于改书签，别动。tag 是会显示成小角标的标记。 */
  var VIEWS = {
    overview: { name: '总览', icon: '◉' },
    brief: { name: '每日简报', icon: '▥' },
    mood: { name: '心情', icon: '♡' },
    health: { name: '检查', icon: '✚' },

    brain: { name: '记忆大脑', icon: '✳' },
    kb: { name: '记忆库', icon: '▤' },
    search: { name: '检索', icon: '⌕' },
    journal: { name: '日记', icon: '✎' },
    reading: { name: '读书', icon: '❧' },
    docs: { name: '文档', icon: '❐' },
    dream: { name: 'Dream', icon: '☾' },

    workbench: { name: '工坊', icon: '✷' },
    review: { name: '审核台', icon: '✓' },
    bili: { name: 'B站', icon: '▷' },
    douyin: { name: '抖音', icon: '♪' },

    devices: { name: '我的设备', icon: '⎔' },   // 2026-11-25：多设备管理 + 手机操控合成一页（主人：「把手机和我的设备可以合在一起」）

    caps: { name: '能力舱', icon: '🧩' },   // 组名就叫「能力」，叶子再叫「能力」在侧栏里读起来像重复
    house: { name: '小屋', icon: '⌂', tag: '实验' },

    settings: { name: '参数', icon: '⚙' },   // 组名就叫「设置」，叶子再叫「设置」侧栏里读起来像重复
    self: { name: '人格', icon: '☺' },
  }

  /* 一级入口。items 的顺序就是二级里的顺序，按「一周里点得最多」排，不按开发顺序。
   * def 是点组名时落到哪一页（必须在本组 items 里，单测会查）。 */
  var GROUPS = [
    { id: 'home', name: '概览', icon: '◉', def: 'overview', items: ['overview', 'brief', 'mood', 'health'] },
    { id: 'memory', name: '记忆', icon: '✳', def: 'brain', items: ['brain', 'kb', 'search', 'journal', 'reading', 'docs', 'dream'] },
    { id: 'tasks', name: '任务', icon: '✷', def: 'workbench', items: ['workbench', 'review', 'bili', 'douyin'] },
    { id: 'devices', name: '设备', icon: '⎔', def: 'devices', items: ['devices'] },
    { id: 'ability', name: '能力', icon: '🧩', def: 'caps', items: ['caps', 'house'] },
    { id: 'setting', name: '设置', icon: '⚙', def: 'settings', foot: true, items: ['settings', 'self'] },
  ]

  /* ---- 派生：扁平的叶子表 + 反查表。下面都是纯函数，不碰 DOM。 ---- */
  var views = []
  var groupOfView = {}
  for (var i = 0; i < GROUPS.length; i++) {
    var g = GROUPS[i]
    g.single = g.items.length === 1
    for (var j = 0; j < g.items.length; j++) {
      var id = g.items[j]
      var v = VIEWS[id]
      if (!v) throw new Error('ia.js: GROUPS 里引用了不存在的页面 ' + id)
      views.push({ id: id, name: v.name, icon: v.icon, tag: v.tag || '', group: g.id })
      groupOfView[id] = g
    }
  }

  function meta(id) {
    var v = VIEWS[id]
    return v ? { id: id, name: v.name, icon: v.icon, tag: v.tag || '' } : { id: id, name: id, icon: '·', tag: '' }
  }

  function groupOf(id) {
    return groupOfView[id] || null
  }

  function defaultView(groupId) {
    for (var k = 0; k < GROUPS.length; k++) if (GROUPS[k].id === groupId) return GROUPS[k].def
    return GROUPS[0].def
  }

  function describe() {
    return GROUPS.map(function (x) {
      return { id: x.id, name: x.name, def: x.def, foot: !!x.foot, items: x.items.slice() }
    })
  }

  root.WE_IA = {
    version: 1,
    groups: GROUPS,
    views: views,
    meta: meta,
    groupOf: groupOf,
    defaultView: defaultView,
    describe: describe,
  }
})(typeof window !== 'undefined' ? window : globalThis)
