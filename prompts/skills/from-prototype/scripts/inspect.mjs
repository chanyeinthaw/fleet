#!/usr/bin/env node
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { chromium } from 'playwright-core'

const USAGE = `Usage: node inspect.mjs <url> [options]

Options:
  --viewport <WxH>           Viewport size in CSS px (default: 1440x1000)
  --dpr <n>                  Device pixel ratio (default: 1)
  --color-scheme <mode>      Emulate prefers-color-scheme: light | dark
  --reduced-motion           Emulate prefers-reduced-motion: reduce
  --wait-for <selector>      Wait for selector after navigation
  --cookie <name=value>      Set cookie on target origin before navigation (repeatable)
  --storage-state <path>     Load Playwright storageState JSON (cookies + localStorage)
  --save-storage-state <p>   Save storageState JSON after running steps
  --step <action>            Action before extraction (repeatable):
                             click:<sel>, hover:<sel>, focus:<sel>, focus-visible:<sel>,
                             fill:<sel>=<val>, press:<key>, wait:<ms>, waitfor:<sel>, eval:<js>
  --outline                  Extract page outline
  --outline-root <target>    Root ID or selector for outline
  --max-depth <n>            Max depth for outline/node
  --max-nodes <n>            Max nodes for outline/node
  --find <query>             Find matching nodes (repeatable)
  --node <target>            Extract deep node spec by ID or selector (repeatable)
  --text <target>            Extract text line counts, wrapped lines, break rules, overflow (repeatable)
  --motion                   Extract motion inventory (runtime animations/transitions, declared rules, keyframes, reduced-motion)
  --audit                    Run visual-defect audit (overflow, overlaps, occlusion, clipping, focus rings, media)
  --no-states                Skip CDP state rules in --node
  --no-tokens                Skip token collection in --node
  --tokens                   Extract page-wide :root CSS custom properties
  --screenshot <path>        Save viewport screenshot PNG
  --full-page                Capture full scrollable page for --screenshot
  --crop <target=path>       Crop node (ID or selector) with 8px padding (repeatable)
  --pad <px>                 Crop padding in CSS px (default: 8)
  --tab-order <n>            Press Tab up to n times (after screenshots) and trace focus
  --timeout <ms>             Navigation timeout in ms (default: 15000)
  --step-timeout <ms>        Per-step locator timeout in ms (default: 5000)
  --json                     Emit raw JSON output
  -h, --help                 Show help`

const STATE_SEL_RE =
  /(?<!\\)(:hover|:focus-visible|:focus-within|:focus|:active|:disabled|:checked|::placeholder|\[aria-[^\]]+\]|\[data-(?:state|active|selected|open|disabled|checked|highlighted|invalid|current)[^\]]*\])/
const VAR_RE = /var\(\s*(--[a-zA-Z0-9_-]+)/g

const findChromium = () => {
  if (process.env.CHROMIUM_PATH && fs.existsSync(process.env.CHROMIUM_PATH)) {
    return process.env.CHROMIUM_PATH
  }
  const cacheDir = path.join(os.homedir(), '.cache', 'ms-playwright')
  if (fs.existsSync(cacheDir)) {
    const entries = fs.readdirSync(cacheDir).sort().reverse()
    for (const prefix of ['chromium_headless_shell-', 'chromium-']) {
      for (const entry of entries) {
        if (!entry.startsWith(prefix)) continue
        const candidates = [
          path.join(cacheDir, entry, 'chrome-headless-shell-linux64', 'chrome-headless-shell'),
          path.join(cacheDir, entry, 'chrome-linux', 'headless_shell'),
          path.join(cacheDir, entry, 'chrome-linux64', 'chrome'),
          path.join(cacheDir, entry, 'chrome-linux', 'chrome'),
          path.join(
            cacheDir,
            entry,
            'chrome-mac-arm64',
            'Google Chrome for Testing.app',
            'Contents',
            'MacOS',
            'Google Chrome for Testing',
          ),
          path.join(cacheDir, entry, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
        ]
        for (const p of candidates) {
          if (fs.existsSync(p)) return p
        }
      }
    }
  }
  for (const p of [
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/google-chrome',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ]) {
    if (fs.existsSync(p)) return p
  }
  throw new Error('No Chromium binary found. Set CHROMIUM_PATH or install Chromium.')
}

const parseViewport = (raw) => {
  const m = String(raw || '1440x1000').match(/^(\d+)x(\d+)$/)
  if (!m) throw new Error(`Invalid --viewport "${raw}" (expected WxH, e.g. 1440x1000)`)
  return { width: Number(m[1]), height: Number(m[2]) }
}

const splitPair = (raw, flag) => {
  let brackets = 0
  let parens = 0
  let quote = ''
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (quote) {
      if (ch === quote && raw[i - 1] !== '\\') quote = ''
      continue
    }
    if (ch === '"' || ch === "'") quote = ch
    else if (ch === '[') brackets++
    else if (ch === ']') brackets = Math.max(0, brackets - 1)
    else if (ch === '(') parens++
    else if (ch === ')') parens = Math.max(0, parens - 1)
    else if (ch === '=' && brackets === 0 && parens === 0 && i > 0 && i < raw.length - 1) {
      return [raw.slice(0, i), raw.slice(i + 1)]
    }
  }
  throw new Error(`Invalid ${flag} "${raw}" (expected key=value)`)
}

const cleanCss = (text) =>
  String(text || '')
    .replace(/\s+/g, ' ')
    .replace(/;\s*$/, '')
    .trim()

const clipStr = (s, max = 240) => {
  const clean = String(s || '').replace(/\s+/g, ' ').trim()
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean
}

const fmtDuration = (ms) => {
  const n = Math.round(Number(ms || 0) * 10) / 10
  if (n >= 1000 && n % 100 === 0) return `${n / 1000}s`
  return `${n}ms`
}

const runStep = async (page, raw, timeout) => {
  const idx = raw.indexOf(':')
  if (idx <= 0) throw new Error(`Invalid --step "${raw}" (expected action:arg)`)
  const action = raw.slice(0, idx).toLowerCase()
  const arg = raw.slice(idx + 1)

  if (action === 'click') {
    await page.locator(arg).first().click({ timeout })
  } else if (action === 'hover') {
    await page.locator(arg).first().hover({ timeout })
  } else if (action === 'focus') {
    await page.locator(arg).first().focus({ timeout })
  } else if (action === 'focus-visible') {
    await page.keyboard.press('Shift')
    await page.locator(arg).first().focus({ timeout })
  } else if (action === 'fill') {
    const [sel, val] = splitPair(arg, '--step fill')
    await page.locator(sel).first().fill(val, { timeout })
  } else if (action === 'press') {
    await page.keyboard.press(arg)
  } else if (action === 'wait') {
    await page.waitForTimeout(Number(arg))
  } else if (action === 'waitfor') {
    await page.locator(arg).first().waitFor({ state: 'visible', timeout })
  } else if (action === 'eval') {
    const value = await page.evaluate((code) => (0, eval)(code), arg)
    return { step: raw, value }
  } else {
    throw new Error(`Unknown --step action "${action}"`)
  }
  return null
}

// Browser-side DOM & computed-style helpers installed once per page run.
const installBrowserHelpers = () => {
  const SKIP_TAGS = new Set([
    'SCRIPT',
    'STYLE',
    'NOSCRIPT',
    'TEMPLATE',
    'LINK',
    'META',
    'HEAD',
    'TITLE',
    'NEXTJS-PORTAL',
  ])
  const BLOCK_TAGS = new Set([
    'ADDRESS',
    'ARTICLE',
    'ASIDE',
    'BLOCKQUOTE',
    'DD',
    'DETAILS',
    'DIALOG',
    'DIV',
    'DL',
    'DT',
    'FIELDSET',
    'FIGCAPTION',
    'FIGURE',
    'FOOTER',
    'FORM',
    'H1',
    'H2',
    'H3',
    'H4',
    'H5',
    'H6',
    'HEADER',
    'HGROUP',
    'HR',
    'LI',
    'MAIN',
    'NAV',
    'OL',
    'P',
    'PRE',
    'SECTION',
    'SUMMARY',
    'UL',
  ])
  const INLINE_TAGS = new Set(['A', 'ABBR', 'B', 'CODE', 'EM', 'I', 'LABEL', 'MARK', 'SMALL', 'SPAN', 'STRONG', 'TIME'])
  const INTERACTIVE_SEL =
    'a[href], button, input:not([type=hidden]), select, textarea, summary, [role=button], [role=tab], [role=menuitem], [role=radio], [role=checkbox], [role=switch], [tabindex]'

  const byId = new Map()
  const byEl = new WeakMap()
  let seq = 0

  const reset = () => {
    byId.clear()
    seq = 0
  }

  const idOf = (el) => {
    const existing = byEl.get(el)
    if (existing && byId.get(existing) === el) return existing
    const id = `n${++seq}`
    byId.set(id, el)
    byEl.set(el, id)
    return id
  }

  const resolve = (target) => {
    if (!target) return document.body
    if (typeof target === 'string' && byId.has(target)) {
      const el = byId.get(target)
      return el && el.isConnected ? el : null
    }
    if (typeof target === 'string') {
      try {
        return document.querySelector(target)
      } catch {
        return null
      }
    }
    return target instanceof Element ? target : null
  }

  const round = (n) => Math.round(n * 10) / 10
  const fmtNum = (n) => String(round(n))

  const fmtPx = (val) => {
    if (!val || val === '0px' || val === '0') return '0'
    return val.replace(/(-?\d+(?:\.\d+)?)px/g, (_, num) => {
      const n = round(parseFloat(num))
      return n === 0 ? '0' : `${n}px`
    })
  }

  const fmtSec = (raw) => {
    const s = String(raw || '').trim()
    if (!s || s === '0s' || s === '0ms') return '0s'
    if (s.endsWith('ms')) {
      const n = parseFloat(s)
      return !Number.isFinite(n) || Math.abs(n) < 0.5 ? '0s' : `${round(n)}ms`
    }
    if (s.endsWith('s')) {
      const n = parseFloat(s)
      if (!Number.isFinite(n) || Math.abs(n) < 0.0005) return '0s'
      if (Math.abs(n) < 1) return `${Math.round(n * 1000)}ms`
      return `${round(n)}s`
    }
    return s
  }

  const splitCssList = (raw) => {
    const out = []
    let cur = ''
    let depth = 0
    for (const ch of String(raw || '')) {
      if (ch === '(') depth++
      else if (ch === ')') depth = Math.max(0, depth - 1)
      else if (ch === ',' && depth === 0) {
        if (cur.trim()) out.push(cur.trim())
        cur = ''
        continue
      }
      cur += ch
    }
    if (cur.trim()) out.push(cur.trim())
    return out
  }

  const formatTransitions = (cs) => {
    const props = splitCssList(cs.transitionProperty)
    const durs = splitCssList(cs.transitionDuration)
    const timings = splitCssList(cs.transitionTimingFunction)
    const delays = splitCssList(cs.transitionDelay)
    const parts = []
    for (let i = 0; i < props.length; i++) {
      const prop = props[i]
      const dur = fmtSec(durs[i % durs.length] || '0s')
      const delay = fmtSec(delays[i % delays.length] || '0s')
      const timing = timings[i % timings.length] || 'ease'
      if (!prop || prop === 'none' || (dur === '0s' && delay === '0s')) continue
      const item = [prop, dur, timing !== 'ease' ? timing : '', delay !== '0s' ? delay : ''].filter(Boolean).join(' ')
      parts.push(item)
    }
    return parts.length > 0 ? parts.join(', ') : null
  }

  const formatAnimations = (cs) => {
    const names = splitCssList(cs.animationName)
    const durs = splitCssList(cs.animationDuration)
    const timings = splitCssList(cs.animationTimingFunction)
    const delays = splitCssList(cs.animationDelay)
    const iters = splitCssList(cs.animationIterationCount)
    const dirs = splitCssList(cs.animationDirection)
    const fills = splitCssList(cs.animationFillMode)
    const states = splitCssList(cs.animationPlayState)
    const parts = []
    for (let i = 0; i < names.length; i++) {
      const name = names[i]
      if (!name || name === 'none') continue
      const dur = fmtSec(durs[i % durs.length] || '0s')
      const timing = timings[i % timings.length] || 'ease'
      const delay = fmtSec(delays[i % delays.length] || '0s')
      const iter = iters[i % iters.length] || '1'
      const dir = dirs[i % dirs.length] || 'normal'
      const fill = fills[i % fills.length] || 'none'
      const play = states[i % states.length] || 'running'
      const item = [
        name,
        dur,
        timing,
        delay !== '0s' ? `delay=${delay}` : '',
        iter !== '1' ? iter : '',
        dir !== 'normal' ? dir : '',
        fill !== 'none' ? fill : '',
        play !== 'running' ? play : '',
      ]
        .filter(Boolean)
        .join(' ')
      parts.push(item)
    }
    return parts.length > 0 ? parts.join(', ') : null
  }

  const toHex = (n) => Math.max(0, Math.min(255, Math.round(Number(n)))).toString(16).padStart(2, '0')

  const fmtColor = (raw) => {
    if (!raw || raw === 'transparent' || raw === 'rgba(0, 0, 0, 0)') return null
    const rgb = raw.match(/^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/)
    if (rgb) {
      const hex = `#${toHex(rgb[1])}${toHex(rgb[2])}${toHex(rgb[3])}`
      if (rgb[4] === undefined) return hex
      const alpha = rgb[4].endsWith('%') ? parseFloat(rgb[4]) / 100 : parseFloat(rgb[4])
      if (alpha <= 0) return null
      if (alpha >= 1) return hex
      return `${hex}/${Math.round(alpha * 100) / 100}`
    }
    return raw.replace(/(\d+\.\d{4})\d+/g, (_, d) => String(parseFloat(d)))
  }

  const collapseSides = (t, r, b, l) => {
    const [vt, vr, vb, vl] = [t, r, b, l].map(fmtPx)
    if (vt === '0' && vr === '0' && vb === '0' && vl === '0') return null
    if (vt === vr && vr === vb && vb === vl) return vt
    if (vt === vb && vr === vl) return `${vt} ${vr}`
    if (vr === vl) return `${vt} ${vr} ${vb}`
    return `${vt} ${vr} ${vb} ${vl}`
  }

  const fmtRect = (r) => ({ x: round(r.left), y: round(r.top), w: round(r.width), h: round(r.height) })
  const fmtRectShort = (r) => `${fmtNum(r.left)},${fmtNum(r.top)} ${fmtNum(r.width)}x${fmtNum(r.height)}`

  const esc = (s) =>
    String(s)
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/&/g, '&amp;')
      .replace(/"/g, '&quot;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')

  const clip = (s, max = 48) => {
    const clean = String(s || '').replace(/\s+/g, ' ').trim()
    return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean
  }

  const directText = (el) => {
    let out = ''
    for (const node of el.childNodes) {
      if (node.nodeType === 3) out += node.textContent || ''
    }
    return out.replace(/\s+/g, ' ').trim()
  }

  const elementLabel = (el) =>
    el.getAttribute('aria-label') ||
    el.getAttribute('placeholder') ||
    el.getAttribute('title') ||
    el.getAttribute('alt') ||
    ''

  const describe = (el) => {
    const tag = el.tagName.toLowerCase()
    const id = el.id ? `#${el.id}` : ''
    const cls =
      typeof el.className === 'string' && el.className.trim()
        ? `.${el.className.trim().split(/\s+/).slice(0, 2).join('.')}`
        : ''
    const label = elementLabel(el) || el.textContent || ''
    const text = clip(label, 32)
    return `<${tag}${id}${cls}>${text ? ` "${text}"` : ''}`
  }

  const isVisuallyHidden = (el, cs, r) => {
    if (SKIP_TAGS.has(el.tagName)) return true
    if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) return true
    if (r.width <= 1 && r.height <= 1 && (cs.overflow === 'hidden' || cs.overflow === 'clip')) return true
    if (r.width === 0 && r.height === 0 && cs.display !== 'contents') {
      if (cs.overflow === 'hidden' || cs.overflow === 'clip' || el.children.length === 0) return true
    }
    return false
  }

  const hasVisibleBorder = (cs) =>
    ['Top', 'Right', 'Bottom', 'Left'].some((side) => {
      const style = cs[`border${side}Style`]
      return style && style !== 'none' && style !== 'hidden' && parseFloat(cs[`border${side}Width`]) > 0
    })

  const hasVisualBox = (cs) =>
    Boolean(
      fmtColor(cs.backgroundColor) ||
        (cs.backgroundImage && cs.backgroundImage !== 'none') ||
        hasVisibleBorder(cs) ||
        (cs.boxShadow && cs.boxShadow !== 'none') ||
        (cs.backdropFilter && cs.backdropFilter !== 'none') ||
        (cs.overflow !== 'visible' && cs.overflow !== 'visible visible'),
    )

  const hasSemanticIdentity = (el) =>
    Boolean(
      el.getAttribute('role') ||
        el.getAttribute('aria-label') ||
        el.getAttribute('aria-labelledby') ||
        el.getAttribute('data-slot') ||
        el.getAttribute('data-state') ||
        el.id,
    )

  const stateSummary = (el) => {
    const parts = []
    if (el.matches(':focus')) parts.push('focus')
    if (el.matches(':focus-visible')) parts.push('focus-visible')
    if (el.matches(':focus-within')) parts.push('focus-within')
    const current = el.getAttribute('aria-current')
    if (current && current !== 'false') parts.push(current === 'true' ? 'current' : `current=${current}`)
    if (el.getAttribute('aria-selected') === 'true') parts.push('selected')
    if (el.getAttribute('aria-pressed') === 'true') parts.push('pressed')
    if (el.getAttribute('aria-checked') === 'true' || el.checked) parts.push('checked')
    const expanded = el.getAttribute('aria-expanded')
    if (expanded !== null) parts.push(`expanded=${expanded}`)
    if (el.getAttribute('aria-disabled') === 'true' || el.disabled) parts.push('disabled')
    if (el.getAttribute('aria-invalid') === 'true') parts.push('invalid')
    if (el.hasAttribute('open')) parts.push('open')
    const dataState = el.getAttribute('data-state')
    if (dataState) parts.push(`data-state=${dataState}`)
    return parts.join(',')
  }

  const formatBorderProps = (cs) => {
    const sides = [
      ['t', 'Top'],
      ['r', 'Right'],
      ['b', 'Bottom'],
      ['l', 'Left'],
    ]
    const vals = sides.map(([, name]) => {
      const style = cs[`border${name}Style`]
      const width = fmtPx(cs[`border${name}Width`])
      if (!style || style === 'none' || style === 'hidden' || width === '0') return null
      const color = fmtColor(cs[`border${name}Color`]) || cs[`border${name}Color`]
      return `${width} ${style} ${color}`
    })
    if (vals[0] && vals.every((v) => v === vals[0])) return [`border=${vals[0]}`]
    const out = []
    sides.forEach(([key], i) => {
      if (vals[i]) out.push(`border-${key}=${vals[i]}`)
    })
    return out
  }

  const firstFont = (stack) => (stack ? stack.split(',')[0].trim().replace(/^["']|["']$/g, '') : '')

  const typoOf = (cs) => ({
    family: firstFont(cs.fontFamily),
    size: fmtPx(cs.fontSize),
    weight: cs.fontWeight,
    line: fmtPx(cs.lineHeight),
    tracking:
      !cs.letterSpacing || cs.letterSpacing === 'normal' || fmtPx(cs.letterSpacing) === '0'
        ? ''
        : fmtPx(cs.letterSpacing),
    color: fmtColor(cs.color) || cs.color,
    align: cs.textAlign,
  })

  const isPseudoRendered = (pcs) => {
    if (!pcs) return false
    const content = pcs.content
    if (!content || content === 'none' || content === 'normal') return false
    const hasText = content !== '""' && content !== "''"
    const w = parseFloat(pcs.width) || 0
    const h = parseFloat(pcs.height) || 0
    return hasText || w > 0 || h > 0 || hasVisualBox(pcs)
  }

  const isNonCenterOrigin = (origin, r) => {
    if (!origin || !r || r.width <= 0 || r.height <= 0) return false
    const nums = origin.match(/-?\d+(?:\.\d+)?/g)
    if (!nums || nums.length < 2) return false
    return Math.abs(parseFloat(nums[0]) - r.width / 2) > 1.5 || Math.abs(parseFloat(nums[1]) - r.height / 2) > 1.5
  }

  const extractStyles = (el, cs, r, parentTypo, includeTypo) => {
    const s = []
    const tag = el.tagName
    const defaultDisplay = BLOCK_TAGS.has(tag) ? 'block' : INLINE_TAGS.has(tag) ? 'inline' : null
    if (cs.display && cs.display !== defaultDisplay) s.push(`display=${cs.display}`)
    if (cs.position && cs.position !== 'static') {
      s.push(`pos=${cs.position}`)
      for (const side of ['top', 'right', 'bottom', 'left']) {
        if (cs[side] && cs[side] !== 'auto') s.push(`${side}=${fmtPx(cs[side])}`)
      }
    }
    if (cs.zIndex && cs.zIndex !== 'auto') s.push(`z=${cs.zIndex}`)
    if (cs.display.includes('flex')) {
      if (cs.flexDirection && cs.flexDirection !== 'row') s.push(`dir=${cs.flexDirection}`)
      if (cs.flexWrap && cs.flexWrap !== 'nowrap') s.push(`wrap=${cs.flexWrap}`)
    }
    if (cs.display.includes('grid')) {
      if (cs.gridTemplateColumns && cs.gridTemplateColumns !== 'none') s.push(`cols=${fmtPx(cs.gridTemplateColumns)}`)
      if (cs.gridTemplateRows && cs.gridTemplateRows !== 'none') s.push(`rows=${fmtPx(cs.gridTemplateRows)}`)
    }
    if (cs.display.includes('flex') || cs.display.includes('grid')) {
      const rg = cs.rowGap === 'normal' ? '0' : fmtPx(cs.rowGap)
      const cg = cs.columnGap === 'normal' ? '0' : fmtPx(cs.columnGap)
      if (rg !== '0' || cg !== '0') s.push(rg === cg ? `gap=${rg}` : `gap=${rg} ${cg}`)
      if (cs.alignItems && cs.alignItems !== 'normal' && cs.alignItems !== 'stretch') s.push(`align=${cs.alignItems}`)
      if (cs.justifyContent && cs.justifyContent !== 'normal' && cs.justifyContent !== 'flex-start') {
        s.push(`justify=${cs.justifyContent}`)
      }
    }
    if (cs.flexGrow && cs.flexGrow !== '0') s.push(`grow=${cs.flexGrow}`)
    if (cs.flexShrink && cs.flexShrink !== '1') s.push(`shrink=${cs.flexShrink}`)
    if (cs.alignSelf && cs.alignSelf !== 'auto') s.push(`self=${cs.alignSelf}`)

    const pad = collapseSides(cs.paddingTop, cs.paddingRight, cs.paddingBottom, cs.paddingLeft)
    if (pad) s.push(`p=${pad}`)
    const mar = collapseSides(cs.marginTop, cs.marginRight, cs.marginBottom, cs.marginLeft)
    if (mar) s.push(`m=${mar}`)

    if (cs.minWidth && cs.minWidth !== '0px' && cs.minWidth !== 'auto') s.push(`min-w=${fmtPx(cs.minWidth)}`)
    if (cs.maxWidth && cs.maxWidth !== 'none') s.push(`max-w=${fmtPx(cs.maxWidth)}`)
    if (cs.minHeight && cs.minHeight !== '0px' && cs.minHeight !== 'auto') s.push(`min-h=${fmtPx(cs.minHeight)}`)
    if (cs.maxHeight && cs.maxHeight !== 'none') s.push(`max-h=${fmtPx(cs.maxHeight)}`)
    if (cs.overflow && cs.overflow !== 'visible' && cs.overflow !== 'visible visible') s.push(`overflow=${cs.overflow}`)

    const bg = fmtColor(cs.backgroundColor)
    if (bg) s.push(`bg=${bg}`)
    if (cs.backgroundImage && cs.backgroundImage !== 'none') s.push(`bg-img=${clip(cs.backgroundImage, 80)}`)
    s.push(...formatBorderProps(cs))
    const rad = collapseSides(
      cs.borderTopLeftRadius,
      cs.borderTopRightRadius,
      cs.borderBottomRightRadius,
      cs.borderBottomLeftRadius,
    )
    if (rad) s.push(`radius=${rad}`)
    if (cs.boxShadow && cs.boxShadow !== 'none') s.push(`shadow=${fmtPx(cs.boxShadow)}`)
    if (cs.outlineStyle && cs.outlineStyle !== 'none' && fmtPx(cs.outlineWidth) !== '0') {
      s.push(`outline=${fmtPx(cs.outlineWidth)} ${cs.outlineStyle} ${fmtColor(cs.outlineColor) || cs.outlineColor}`)
      s.push(`outline-offset=${fmtPx(cs.outlineOffset)}`)
    }
    if (cs.opacity && cs.opacity !== '1') s.push(`opacity=${cs.opacity}`)
    if (cs.backdropFilter && cs.backdropFilter !== 'none') s.push(`backdrop=${cs.backdropFilter}`)
    if (cs.transform && cs.transform !== 'none' && cs.transform !== 'matrix(1, 0, 0, 1, 0, 0)') {
      s.push(`transform=${cs.transform}`)
    }

    const tr = formatTransitions(cs)
    if (tr) s.push(`transition=${tr}`)
    const anim = formatAnimations(cs)
    if (anim) s.push(`animation=${anim}`)
    const timeline = cs.animationTimeline
    if (timeline && timeline !== 'auto') s.push(`animation-timeline=${timeline}`)
    const animRange = cs.animationRange
    if (animRange && animRange !== 'normal') s.push(`animation-range=${animRange}`)
    if ((cs.transform !== 'none' || tr || anim) && isNonCenterOrigin(cs.transformOrigin, r)) {
      s.push(`origin=${fmtPx(cs.transformOrigin)}`)
    }
    if (cs.willChange && cs.willChange !== 'auto') s.push(`will-change=${cs.willChange}`)

    if (cs.cursor && cs.cursor !== 'auto' && cs.cursor !== 'default' && cs.cursor !== 'text') {
      s.push(`cursor=${cs.cursor}`)
    }

    const typo = typoOf(cs)
    if (includeTypo) {
      const fontDiff =
        !parentTypo ||
        typo.size !== parentTypo.size ||
        typo.weight !== parentTypo.weight ||
        typo.line !== parentTypo.line ||
        typo.family !== parentTypo.family
      if (fontDiff) {
        const fam = !parentTypo || typo.family !== parentTypo.family ? ` "${typo.family}"` : ''
        s.push(`font=${typo.weight} ${typo.size}/${typo.line}${fam}`)
      }
      if (typo.tracking && (!parentTypo || typo.tracking !== parentTypo.tracking)) s.push(`tracking=${typo.tracking}`)
      if (typo.color && (!parentTypo || typo.color !== parentTypo.color)) s.push(`color=${typo.color}`)
      if (
        typo.align &&
        typo.align !== 'start' &&
        typo.align !== 'left' &&
        (!parentTypo || typo.align !== parentTypo.align)
      ) {
        s.push(`text-align=${typo.align}`)
      }
      if (cs.textDecorationLine && cs.textDecorationLine !== 'none') s.push(`decoration=${cs.textDecorationLine}`)
      if (cs.textTransform && cs.textTransform !== 'none') s.push(`transform-text=${cs.textTransform}`)
      if (cs.whiteSpace && cs.whiteSpace !== 'normal') s.push(`white-space=${cs.whiteSpace}`)
      if (cs.textOverflow && cs.textOverflow !== 'clip') s.push(`text-overflow=${cs.textOverflow}`)
      if (cs.fontVariantNumeric && cs.fontVariantNumeric !== 'normal') s.push(`numeric=${cs.fontVariantNumeric}`)
    }
    return { text: s.join(' '), typo }
  }

  const outline = (opts = {}) => {
    const { root = null, maxDepth = 6, maxNodes = 180 } = opts
    if (!root) reset()
    const startEl = resolve(root)
    if (!startEl) return { error: `Target not found: ${root}` }

    let count = 0
    let truncated = false

    const buildNode = (el, depth) => {
      if (count >= maxNodes) {
        truncated = true
        return null
      }
      const cs = getComputedStyle(el)
      const r = el.getBoundingClientRect()
      if (isVisuallyHidden(el, cs, r)) return null

      const tag = el.tagName.toLowerCase()
      const role = el.getAttribute('role') || ''
      const label = elementLabel(el)
      const text = directText(el)
      const state = stateSummary(el)

      if (tag === 'svg') {
        count++
        return { el, tag, role, label, text: '', state, r, children: [], hiddenChildren: 0 }
      }

      const childNodes = []
      let hiddenChildren = 0
      if (depth < maxDepth) {
        for (const child of el.children) {
          const built = buildNode(child, depth + 1)
          if (built) childNodes.push(built)
        }
      } else {
        for (const child of el.children) {
          if (!SKIP_TAGS.has(child.tagName)) hiddenChildren++
        }
      }

      const collapsible =
        (tag === 'div' || tag === 'span') &&
        !hasSemanticIdentity(el) &&
        !text &&
        !label &&
        !state &&
        !hasVisualBox(cs) &&
        childNodes.length === 1 &&
        hiddenChildren === 0
      if (collapsible) return childNodes[0]

      if (
        el !== startEl &&
        !text &&
        !label &&
        !state &&
        childNodes.length === 0 &&
        hiddenChildren === 0 &&
        !hasVisualBox(cs) &&
        tag !== 'img' &&
        tag !== 'input' &&
        tag !== 'hr'
      ) {
        return null
      }

      count++
      return { el, tag, role, label, text, state, r, children: childNodes, hiddenChildren }
    }

    const tree = buildNode(startEl, 0)
    if (!tree) return { error: 'Target element is hidden or empty' }

    const lines = [
      `<page url="${esc(location.href)}" viewport="${innerWidth}x${innerHeight}" scroll="${document.documentElement.scrollWidth}x${document.documentElement.scrollHeight}" dpr="${devicePixelRatio}">`,
    ]
    const render = (n, indent) => {
      const attrs = [`id="${idOf(n.el)}"`]
      if (n.role) attrs.push(`role="${esc(n.role)}"`)
      if (n.label) attrs.push(`label="${esc(clip(n.label, 40))}"`)
      if (n.text) attrs.push(`text="${esc(clip(n.text, 44))}"`)
      if (n.state) attrs.push(`state="${esc(n.state)}"`)
      attrs.push(`x="${fmtNum(n.r.left)}" y="${fmtNum(n.r.top)}" w="${fmtNum(n.r.width)}" h="${fmtNum(n.r.height)}"`)
      if (n.hiddenChildren > 0) attrs.push(`children="${n.hiddenChildren}"`)
      const pad = '  '.repeat(indent)
      if (n.children.length === 0) {
        lines.push(`${pad}<${n.tag} ${attrs.join(' ')} />`)
      } else {
        lines.push(`${pad}<${n.tag} ${attrs.join(' ')}>`)
        for (const c of n.children) render(c, indent + 1)
        lines.push(`${pad}</${n.tag}>`)
      }
    }
    render(tree, 1)
    if (truncated) lines.push(`  <!-- truncated at ${maxNodes} nodes; pass --outline-root <selector> to drill in -->`)
    lines.push('</page>')
    return lines.join('\n')
  }

  const nodeTree = (target, opts = {}) => {
    const { maxDepth = 8, maxNodes = 120 } = opts
    const rootEl = resolve(target)
    if (!rootEl) return { error: `Target not found: ${target}` }

    const rootRect = rootEl.getBoundingClientRect()
    const lines = []
    const visitedEls = []
    const visitedMeta = []
    const usedColors = new Set()
    const usedTypo = new Set()
    const usedRadii = new Set()
    const usedShadows = new Set()
    let truncated = false

    const recordUsage = (cs, hasText) => {
      const bg = fmtColor(cs.backgroundColor)
      if (bg) usedColors.add(bg)
      if (hasText) {
        const fg = fmtColor(cs.color)
        if (fg) usedColors.add(fg)
      }
      for (const side of ['Top', 'Right', 'Bottom', 'Left']) {
        const style = cs[`border${side}Style`]
        if (style && style !== 'none' && style !== 'hidden' && parseFloat(cs[`border${side}Width`]) > 0) {
          const bc = fmtColor(cs[`border${side}Color`])
          if (bc) usedColors.add(bc)
        }
      }
      const rad = collapseSides(
        cs.borderTopLeftRadius,
        cs.borderTopRightRadius,
        cs.borderBottomRightRadius,
        cs.borderBottomLeftRadius,
      )
      if (rad) usedRadii.add(rad)
      if (cs.boxShadow && cs.boxShadow !== 'none') usedShadows.add(fmtPx(cs.boxShadow))
      if (hasText) {
        const t = typoOf(cs)
        usedTypo.add(`${t.weight} ${t.size}/${t.line} "${t.family}"`)
      }
    }

    const walk = (el, depth, indent, parentTypo) => {
      if (visitedEls.length >= maxNodes) {
        truncated = true
        return
      }
      const cs = getComputedStyle(el)
      const r = el.getBoundingClientRect()
      if (isVisuallyHidden(el, cs, r)) return

      const tag = el.tagName.toLowerCase()
      const text = directText(el)
      const role = el.getAttribute('role') || ''
      const label = elementLabel(el)
      const state = stateSummary(el)
      const isForm = tag === 'input' || tag === 'textarea' || tag === 'select'

      const beforeCs = getComputedStyle(el, '::before')
      const afterCs = getComputedStyle(el, '::after')
      const hasBefore = isPseudoRendered(beforeCs)
      const hasAfter = isPseudoRendered(afterCs)

      const { text: styleText, typo } = extractStyles(el, cs, r, parentTypo, el === rootEl || Boolean(text) || isForm)

      const trivialWrapper =
        el !== rootEl &&
        (tag === 'div' || tag === 'span') &&
        !text &&
        !label &&
        !state &&
        !hasSemanticIdentity(el) &&
        !styleText &&
        !hasBefore &&
        !hasAfter &&
        el.children.length === 1

      if (trivialWrapper) {
        walk(el.children[0], depth, indent, parentTypo)
        return
      }

      const id = idOf(el)
      const cls = typeof el.className === 'string' ? el.className.trim() : ''
      visitedEls.push(el)
      visitedMeta.push({
        id,
        sig: `${tag}|${role}|${cls}`,
        interactive: el.matches(INTERACTIVE_SEL) || cs.cursor === 'pointer',
        focusable: el.matches(INTERACTIVE_SEL),
      })
      recordUsage(cs, Boolean(text) || isForm)

      const pad = '  '.repeat(indent)
      if (tag === 'svg') {
        const attrs = [`id="${id}"`, `rect="${fmtRectShort(r)}"`]
        const vb = el.getAttribute('viewBox')
        if (vb) attrs.push(`viewBox="${esc(vb)}"`)
        const fill = el.getAttribute('fill') || fmtColor(cs.fill)
        const stroke = el.getAttribute('stroke') || fmtColor(cs.stroke)
        const sw = el.getAttribute('stroke-width') || (cs.strokeWidth !== '1px' ? cs.strokeWidth : '')
        if (fill && fill !== 'none') attrs.push(`fill="${esc(fill)}"`)
        if (stroke && stroke !== 'none') attrs.push(`stroke="${esc(stroke)}"`)
        if (sw) attrs.push(`stroke-width="${esc(sw)}"`)
        const shapes = el.querySelectorAll('path,circle,rect,line,polyline,polygon,ellipse').length
        if (shapes) attrs.push(`shapes="${shapes}"`)
        lines.push(`${pad}<svg ${attrs.join(' ')} />`)
        return
      }

      const attrs = [`id="${id}"`]
      if (role) attrs.push(`role="${esc(role)}"`)
      if (label) attrs.push(`label="${esc(clip(label, 60))}"`)
      if (state) attrs.push(`state="${esc(state)}"`)
      if (tag === 'a' && el.getAttribute('href')) attrs.push(`href="${esc(clip(el.getAttribute('href'), 60))}"`)
      if (tag === 'img' && el.getAttribute('src')) attrs.push(`src="${esc(clip(el.getAttribute('src'), 80))}"`)
      if (isForm) {
        if (el.type) attrs.push(`type="${esc(el.type)}"`)
        if (el.value) attrs.push(`value="${esc(clip(el.value, 60))}"`)
      }
      if (el.getAttribute('data-slot')) attrs.push(`slot="${esc(el.getAttribute('data-slot'))}"`)
      attrs.push(`rect="${fmtRectShort(r)}"`)
      if (cls) attrs.push(`class="${esc(clip(cls, 80))}"`)

      const hasKids = el.children.length > 0 && depth < maxDepth
      const placeholderColor = isForm ? fmtColor(getComputedStyle(el, '::placeholder').color) : null
      const hasBody = Boolean(
        styleText ||
          text ||
          hasBefore ||
          hasAfter ||
          hasKids ||
          placeholderColor ||
          (el.children.length > 0 && depth >= maxDepth),
      )

      if (!hasBody) {
        lines.push(`${pad}<${tag} ${attrs.join(' ')} />`)
        return
      }

      lines.push(`${pad}<${tag} ${attrs.join(' ')}>`)
      if (styleText) lines.push(`${pad}  style: ${styleText}`)
      if (placeholderColor) lines.push(`${pad}  ::placeholder: color=${placeholderColor}`)
      if (hasBefore) {
        const bs = extractStyles(el, beforeCs, r, typo, true).text
        lines.push(`${pad}  ::before: content=${beforeCs.content}${bs ? ` ${bs}` : ''}`)
      }
      if (text) lines.push(`${pad}  "${clip(text, 160)}"`)
      if (hasKids) {
        for (const child of el.children) walk(child, depth + 1, indent + 1, typo)
      } else if (el.children.length > 0) {
        lines.push(`${pad}  <!-- ${el.children.length} children omitted at maxDepth=${maxDepth} -->`)
      }
      if (hasAfter) {
        const as = extractStyles(el, afterCs, r, typo, true).text
        lines.push(`${pad}  ::after: content=${afterCs.content}${as ? ` ${as}` : ''}`)
      }
      lines.push(`${pad}</${tag}>`)
    }

    walk(rootEl, 0, 0, null)
    globalThis.__inspectVisited = visitedEls

    return {
      meta: {
        id: idOf(rootEl),
        tag: rootEl.tagName.toLowerCase(),
        role: rootEl.getAttribute('role') || null,
        label: elementLabel(rootEl) || null,
        rect: fmtRect(rootRect),
        viewport: { w: innerWidth, h: innerHeight },
        dpr: devicePixelRatio,
      },
      tree: lines.join('\n'),
      nodeCount: visitedEls.length,
      truncated,
      visitedMeta,
      usage: {
        colors: [...usedColors],
        typography: [...usedTypo],
        radii: [...usedRadii],
        shadows: [...usedShadows],
      },
    }
  }

  const find = (query, limit = 20) => {
    const q = String(query || '').trim().toLowerCase()
    if (!q) return []
    const matches = []
    for (const el of document.querySelectorAll('*')) {
      if (matches.length >= limit) break
      const cs = getComputedStyle(el)
      const r = el.getBoundingClientRect()
      if (isVisuallyHidden(el, cs, r)) continue
      const role = (el.getAttribute('role') || '').toLowerCase()
      const label = elementLabel(el).toLowerCase()
      const text = directText(el).toLowerCase()
      const slot = (el.getAttribute('data-slot') || '').toLowerCase()
      if (text.includes(q) || label.includes(q) || role === q || slot.includes(q)) {
        matches.push({
          id: idOf(el),
          tag: el.tagName.toLowerCase(),
          role: role || null,
          label: clip(elementLabel(el), 40) || null,
          text: clip(directText(el), 60) || null,
          rect: fmtRect(r),
        })
      }
    }
    return matches
  }

  const textMetrics = (target) => {
    const root = resolve(target)
    if (!root) return { error: `Target not found: ${target}` }

    const measureLines = (el) => {
      const tops = []
      const range = document.createRange()
      const textNodes = []
      for (const child of el.childNodes) {
        if (child.nodeType !== 3 || !child.textContent?.trim()) continue
        textNodes.push(child)
        range.selectNodeContents(child)
        for (const rect of range.getClientRects()) {
          if (rect.width <= 0 || rect.height <= 0) continue
          if (!tops.some((y) => Math.abs(y - rect.top) <= 3)) tops.push(rect.top)
        }
      }
      const count = tops.length
      if (count <= 1) return { count, wrapped: null }

      const bands = []
      let scanned = 0
      for (const node of textNodes) {
        const s = node.textContent || ''
        for (let i = 0; i < s.length && scanned < 220; i++, scanned++) {
          const ch = s[i]
          if (ch === '\n' || ch === '\r') continue
          range.setStart(node, i)
          range.setEnd(node, i + 1)
          const rect = range.getBoundingClientRect()
          if (rect.width <= 0 && rect.height <= 0) {
            if (bands.length > 0 && /\s/.test(ch)) bands[bands.length - 1].text += ch
            continue
          }
          let band = bands.find((b) => Math.abs(b.top - rect.top) <= 3)
          if (!band) {
            band = { top: rect.top, text: '' }
            bands.push(band)
          }
          band.text += ch
        }
      }
      bands.sort((a, b) => a.top - b.top)
      const wrapped = bands.map((b) => b.text.replace(/\s+/g, ' ').trim()).filter(Boolean)
      return { count: wrapped.length || count, wrapped: wrapped.length > 1 ? wrapped : null }
    }

    const items = []
    const all = [root, ...root.querySelectorAll('*')]
    for (const el of all) {
      if (items.length >= 80) break
      const text = directText(el)
      if (!text) continue
      const cs = getComputedStyle(el)
      const r = el.getBoundingClientRect()
      if (isVisuallyHidden(el, cs, r) || r.width <= 0 || r.height <= 0) continue

      const { count: lines, wrapped } = measureLines(el)
      const ovX = el.scrollWidth > el.clientWidth + 1
      const ovY = el.scrollHeight > el.clientHeight + 1
      const rules = []
      if (cs.whiteSpace && cs.whiteSpace !== 'normal') rules.push(`ws=${cs.whiteSpace}`)
      if (cs.wordBreak && cs.wordBreak !== 'normal') rules.push(`wb=${cs.wordBreak}`)
      if (cs.overflowWrap && cs.overflowWrap !== 'normal') rules.push(`ow=${cs.overflowWrap}`)
      if (cs.lineBreak && cs.lineBreak !== 'auto') rules.push(`lb=${cs.lineBreak}`)
      if (cs.hyphens && cs.hyphens !== 'manual' && cs.hyphens !== 'none') rules.push(`hyphens=${cs.hyphens}`)
      if (cs.textWrap && cs.textWrap !== 'wrap') rules.push(`tw=${cs.textWrap}`)
      if (cs.textOverflow && cs.textOverflow !== 'clip') rules.push(`to=${cs.textOverflow}`)
      if (cs.overflow && cs.overflow !== 'visible' && cs.overflow !== 'visible visible') rules.push(`ov=${cs.overflow}`)
      const clamp = cs.getPropertyValue('-webkit-line-clamp')
      if (clamp && clamp !== 'none' && clamp !== '0') rules.push(`clamp=${clamp}`)

      items.push({
        tag: el.tagName.toLowerCase(),
        text: clip(text, 60),
        w: round(r.width),
        h: round(r.height),
        lines,
        wrapped,
        overflow: ovX && ovY ? 'xy' : ovX ? 'x' : ovY ? 'y' : null,
        font: `${cs.fontWeight} ${cs.fontSize}/${cs.lineHeight} ${firstFont(cs.fontFamily)}`,
        rules,
      })
    }
    return { count: items.length, items }
  }

  const visualAudit = () => {
    const findings = []
    const inViewport = (r) => r.right > 0 && r.left < innerWidth && r.bottom > 0 && r.top < innerHeight

    const dialogs = [...document.querySelectorAll('[role=dialog], [aria-modal=true], dialog[open]')].filter((d) => {
      const cs = getComputedStyle(d)
      const r = d.getBoundingClientRect()
      return !isVisuallyHidden(d, cs, r) && r.width > 0 && r.height > 0
    })
    const scope = dialogs.length > 0 ? dialogs[dialogs.length - 1] : document.body

    if (document.documentElement.scrollWidth > innerWidth + 1) {
      const offenders = []
      for (const el of scope.querySelectorAll('*')) {
        if (offenders.length >= 3) break
        const r = el.getBoundingClientRect()
        if (r.width > 0 && r.right > innerWidth + 2) {
          const cs = getComputedStyle(el)
          if (!isVisuallyHidden(el, cs, r)) offenders.push(`${describe(el)} (right=${Math.round(r.right)})`)
        }
      }
      findings.push(
        `horizontal-overflow: scrollWidth=${document.documentElement.scrollWidth}px > viewport=${innerWidth}px${offenders.length ? ` | ${offenders.join(', ')}` : ''}`,
      )
    }

    const isFixedOrSticky = (el) => {
      let cur = el
      while (cur && cur !== document.body && cur !== document.documentElement) {
        const p = getComputedStyle(cur).position
        if (p === 'fixed' || p === 'sticky') return true
        cur = cur.parentElement
      }
      return false
    }

    const visibleRect = (el, r) => {
      let left = Math.max(0, r.left)
      let top = Math.max(0, r.top)
      let right = Math.min(innerWidth, r.right)
      let bottom = Math.min(innerHeight, r.bottom)
      let anc = el.parentElement
      while (anc && anc !== document.body && anc !== document.documentElement) {
        const acs = getComputedStyle(anc)
        if (/(hidden|clip|auto|scroll)/.test(`${acs.overflowX} ${acs.overflowY}`)) {
          const ar = anc.getBoundingClientRect()
          left = Math.max(left, ar.left)
          top = Math.max(top, ar.top)
          right = Math.min(right, ar.right)
          bottom = Math.min(bottom, ar.bottom)
        }
        anc = anc.parentElement
      }
      const w = right - left
      const h = bottom - top
      return w > 0 && h > 0 ? { left, top, right, bottom, width: w, height: h } : null
    }

    let occludedCount = 0
    for (const el of scope.querySelectorAll(INTERACTIVE_SEL)) {
      if (occludedCount >= 5) break
      if (el.disabled || el.getAttribute('aria-disabled') === 'true') continue
      const cs = getComputedStyle(el)
      const rawR = el.getBoundingClientRect()
      if (isVisuallyHidden(el, cs, rawR) || !inViewport(rawR)) continue
      const r = visibleRect(el, rawR)
      if (!r || r.width < 8 || r.height < 8) continue
      if (cs.pointerEvents === 'none') continue
      const cx = Math.min(innerWidth - 1, Math.max(1, r.left + r.width / 2))
      const cy = Math.min(innerHeight - 1, Math.max(1, r.top + r.height / 2))
      const hit = document.elementFromPoint(cx, cy)
      if (hit && !el.contains(hit) && !hit.contains(el)) {
        if (hit.closest('nextjs-portal')) continue
        if (!isFixedOrSticky(el) && isFixedOrSticky(hit)) continue
        occludedCount++
        findings.push(`occluded: ${describe(el)} at (${Math.round(cx)},${Math.round(cy)}) blocked by ${describe(hit)}`)
      }
    }

    const leaves = []
    for (const el of scope.querySelectorAll('*')) {
      const tag = el.tagName
      if (SKIP_TAGS.has(tag) || tag === 'OPTION') continue
      const direct = directText(el)
      const isMedia = tag === 'IMG' || tag === 'SVG' || tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT'
      if (!direct && !isMedia) continue
      const cs = getComputedStyle(el)
      const r = el.getBoundingClientRect()
      if (isVisuallyHidden(el, cs, r) || !inViewport(r)) continue

      if (tag === 'IMG') {
        if (!el.complete || el.naturalWidth === 0) {
          findings.push(`broken-img: ${describe(el)} src=${clip(el.getAttribute('src') || '', 60)}`)
        } else if (cs.objectFit === 'fill' && r.width > 8 && r.height > 8) {
          const nat = el.naturalWidth / el.naturalHeight
          const ren = r.width / r.height
          if (Math.abs(nat - ren) / Math.max(nat, ren) > 0.15) {
            findings.push(
              `distorted-img: ${describe(el)} natural=${el.naturalWidth}x${el.naturalHeight} rendered=${Math.round(r.width)}x${Math.round(r.height)}`,
            )
          }
        }
      }

      if (
        direct &&
        (cs.overflow === 'hidden' || cs.overflow === 'clip' || cs.overflowX === 'hidden' || cs.overflowY === 'hidden')
      ) {
        const clamp = cs.getPropertyValue('-webkit-line-clamp')
        const intentional = cs.textOverflow === 'ellipsis' || (clamp && clamp !== 'none' && clamp !== '0')
        if (!intentional && (el.scrollWidth > el.clientWidth + 2 || el.scrollHeight > el.clientHeight + 2)) {
          findings.push(
            `clipped-text: ${describe(el)} client=${el.clientWidth}x${el.clientHeight} scroll=${el.scrollWidth}x${el.scrollHeight}`,
          )
        }
      }

      if (cs.pointerEvents !== 'none' && leaves.length < 180) {
        const vr = visibleRect(el, r)
        if (vr) leaves.push({ el, r: vr, fixed: isFixedOrSticky(el) })
      }
    }

    let overlapCount = 0
    for (let i = 0; i < leaves.length && overlapCount < 6; i++) {
      for (let j = i + 1; j < leaves.length && overlapCount < 6; j++) {
        const a = leaves[i]
        const b = leaves[j]
        if (a.fixed !== b.fixed) continue
        if (a.el.contains(b.el) || b.el.contains(a.el)) continue
        const ow = Math.min(a.r.right, b.r.right) - Math.max(a.r.left, b.r.left)
        const oh = Math.min(a.r.bottom, b.r.bottom) - Math.max(a.r.top, b.r.top)
        if (ow > 4 && oh > 4) {
          overlapCount++
          findings.push(`overlap: ${describe(a.el)} overlaps ${describe(b.el)} by ${Math.round(ow)}x${Math.round(oh)}px`)
        }
      }
    }

    const active = document.activeElement
    if (active && active !== document.body && active !== document.documentElement) {
      const acs = getComputedStyle(active)
      const ar = active.getBoundingClientRect()
      const hasOutline = (cs) => cs.outlineStyle && cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) > 0
      const hasRingShadow = (cs) => {
        if (!cs.boxShadow || cs.boxShadow === 'none') return false
        return /\b0px\s+0px\s+0px\s+[1-9]/.test(cs.boxShadow)
      }
      const elOut = hasOutline(acs)
      const elRing = hasRingShadow(acs)
      const parent = active.parentElement
      const pcs = parent ? getComputedStyle(parent) : null
      const pOut = pcs ? hasOutline(pcs) : false
      const pRing = pcs ? hasRingShadow(pcs) : false

      if ((elOut && elRing) || (elOut && (pOut || pRing)) || (elRing && pOut)) {
        findings.push(
          `double-focus-ring: ${describe(active)} (el: outline=${elOut}, ring=${elRing}; parent: outline=${pOut}, ring=${pRing})`,
        )
      } else if (
        active.matches(':focus-visible') &&
        !elOut &&
        !elRing &&
        !pOut &&
        !pRing &&
        (!acs.boxShadow || acs.boxShadow === 'none')
      ) {
        findings.push(`missing-focus-ring: ${describe(active)} matches :focus-visible with no outline or shadow`)
      }

      if (elOut) {
        const padOut = (parseFloat(acs.outlineWidth) || 0) + Math.max(0, parseFloat(acs.outlineOffset) || 0)
        let anc = active.parentElement
        while (anc && anc !== document.body) {
          const cs = getComputedStyle(anc)
          if (cs.overflow === 'hidden' || cs.overflow === 'clip' || cs.overflowX === 'hidden' || cs.overflowY === 'hidden') {
            const cr = anc.getBoundingClientRect()
            if (
              ar.left - padOut < cr.left - 0.5 ||
              ar.right + padOut > cr.right + 0.5 ||
              ar.top - padOut < cr.top - 0.5 ||
              ar.bottom + padOut > cr.bottom + 0.5
            ) {
              findings.push(`clipped-focus-ring: ${describe(active)} ring (${padOut}px) clipped by ${describe(anc)}`)
              break
            }
          }
          anc = anc.parentElement
        }
      }
    }

    return findings
  }

  const collectMotionInventory = () => {
    const declared = []
    const seenSig = new Set()
    const usedKeyframeNames = new Set()
    for (const el of document.querySelectorAll('*')) {
      if (SKIP_TAGS.has(el.tagName)) continue
      const cs = getComputedStyle(el)
      const r = el.getBoundingClientRect()
      if (isVisuallyHidden(el, cs, r)) continue
      const transition = formatTransitions(cs)
      const animation = formatAnimations(cs)
      const timeline = cs.animationTimeline && cs.animationTimeline !== 'auto' ? cs.animationTimeline : null
      const range = cs.animationRange && cs.animationRange !== 'normal' ? cs.animationRange : null
      if (!transition && !animation && !timeline) continue
      if (animation) {
        for (const n of splitCssList(cs.animationName)) {
          if (n && n !== 'none') usedKeyframeNames.add(n)
        }
      }
      const cls = typeof el.className === 'string' ? el.className.trim().split(/\s+/).slice(0, 3).join('.') : ''
      const sig = `${el.tagName}|${cls}|${transition || ''}|${animation || ''}|${timeline || ''}|${range || ''}`
      if (seenSig.has(sig)) continue
      seenSig.add(sig)
      declared.push({
        target: describe(el),
        ...(transition ? { transition } : {}),
        ...(animation ? { animation } : {}),
        ...(timeline ? { timeline } : {}),
        ...(range ? { range } : {}),
        infinite: splitCssList(cs.animationIterationCount).includes('infinite') && Boolean(animation),
      })
      if (declared.length >= 80) break
    }

    const keyframes = {}
    const reducedMotionRules = []
    const walkRules = (rules, inReduced) => {
      for (const rule of rules) {
        if (rule.type === 7) {
          const stops = [...rule.cssRules].map((kf) => `${kf.keyText} { ${kf.style.cssText.replace(/\s+/g, ' ').replace(/;\s*$/, '').trim()} }`)
          keyframes[rule.name] = stops.join(' ')
        } else if (rule.type === 4) {
          const cond = rule.conditionText || ''
          const isReduced = inReduced || /prefers-reduced-motion\s*:\s*reduce/i.test(cond)
          if (isReduced) {
            walkRules(rule.cssRules, true)
          } else if (!cond || window.matchMedia(cond).matches) {
            walkRules(rule.cssRules, false)
          }
        } else if (inReduced && rule.type === 1) {
          if (reducedMotionRules.length < 30) {
            const css = rule.style.cssText
              .replace(/\s+/g, ' ')
              .replace(/;\s*$/, '')
              .replace(/animation:\s*auto ease 0s 1 normal none running none/g, 'animation: none')
              .trim()
            reducedMotionRules.push(`${rule.selectorText} { ${css} }`)
          }
        } else if (rule.cssRules && rule.cssRules.length > 0) {
          walkRules(rule.cssRules, inReduced)
        }
      }
    }
    for (const sheet of document.styleSheets) {
      try {
        walkRules(sheet.cssRules, false)
      } catch {}
    }

    return {
      declared,
      usedKeyframeNames: [...usedKeyframeNames],
      keyframes,
      reducedMotionRules,
      reducedMotionActive: window.matchMedia('(prefers-reduced-motion: reduce)').matches,
    }
  }

  const cropRect = (target) => {
    const el = resolve(target)
    if (!el) return { error: `Target not found: ${target}` }
    let r = el.getBoundingClientRect()
    if (r.top < 0 || r.bottom > innerHeight || r.left < 0 || r.right > innerWidth) {
      el.scrollIntoView({ block: 'center', inline: 'nearest' })
      r = el.getBoundingClientRect()
    }
    return { x: r.left, y: r.top, w: r.width, h: r.height }
  }

  const resolveVars = (target, names) => {
    const el = resolve(target) || document.documentElement
    const refCs = getComputedStyle(el)
    const docCs = getComputedStyle(document.documentElement)
    const out = {}
    for (const name of names) {
      const val = refCs.getPropertyValue(name).trim() || docCs.getPropertyValue(name).trim()
      if (val) out[name] = val
    }
    return out
  }

  globalThis.__inspect = {
    outline,
    nodeTree,
    find,
    textMetrics,
    visualAudit,
    collectMotionInventory,
    cropRect,
    resolveVars,
  }

  return {
    url: location.href,
    title: document.title,
    viewport: { w: innerWidth, h: innerHeight },
    scroll: { w: document.documentElement.scrollWidth, h: document.documentElement.scrollHeight },
    dpr: devicePixelRatio,
  }
}

const collectLoadedFonts = async (page) =>
  page.evaluate(() => {
    const loaded = new Map()
    const failed = new Set()
    for (const f of document.fonts) {
      const fam = f.family.replace(/^["']|["']$/g, '')
      if (f.status === 'loaded') {
        if (!loaded.has(fam)) loaded.set(fam, new Set())
        loaded.get(fam).add(f.weight)
      } else if (f.status === 'error') {
        failed.add(`${fam}:${f.weight}`)
      }
    }
    return {
      loaded: [...loaded.entries()].map(([family, weights]) => ({
        family,
        weights: [...weights].sort((a, b) => Number(a) - Number(b)),
      })),
      failed: [...failed],
    }
  })

const formatCdpKeyframeRule = (kfRule) => {
  const name = kfRule.animationName?.text
  if (!name) return null
  const stops = (kfRule.keyframes || [])
    .map((k) => {
      const css = cleanCss(k.style?.cssText)
      return css ? `${k.keyText?.text || ''} { ${css} }` : null
    })
    .filter(Boolean)
  return stops.length > 0 ? { name, body: stops.join(' ') } : null
}

const matchedSelectorsOf = (match) => {
  const selectors = match.rule?.selectorList?.selectors || []
  const indices = match.matchingSelectors || []
  const picked = indices.map((i) => selectors[i]?.text).filter(Boolean)
  return picked.length > 0 ? picked : [match.rule?.selectorList?.text || ''].filter(Boolean)
}

const collectCdpNodeData = async (cdp, page, target, visitedMeta, { includeStates, includeTokens }) => {
  const varNames = new Set()
  const keyframes = new Map()
  const stateMap = new Map()

  try {
    await cdp.send('DOM.getDocument', { depth: 0 })
    const { result: arrObj } = await cdp.send('Runtime.evaluate', {
      expression: 'globalThis.__inspectVisited',
      returnByValue: false,
    })
    if (!arrObj?.objectId) return { cssVars: {}, states: [], keyframes: {} }

    const { result: props } = await cdp.send('Runtime.getProperties', {
      objectId: arrObj.objectId,
      ownProperties: true,
    })
    const elemEntries = props
      .filter((p) => /^\d+$/.test(p.name) && p.value?.objectId)
      .map((p) => ({ idx: Number(p.name), objectId: p.value.objectId }))

    const resolvedNodes = (
      await Promise.all(
        elemEntries.map(async ({ idx, objectId }) => {
          try {
            const { nodeId } = await cdp.send('DOM.requestNode', { objectId })
            return nodeId ? { nodeId, ...visitedMeta[idx] } : null
          } catch {
            return null
          }
        }),
      )
    ).filter(Boolean)

    const recordMatched = (item, matched, isForced) => {
      if (!matched) return
      for (const kf of matched.cssKeyframesRules || []) {
        const parsed = formatCdpKeyframeRule(kf)
        if (parsed && !keyframes.has(parsed.name)) keyframes.set(parsed.name, parsed.body)
      }
      if (includeTokens && matched.inlineStyle?.cssText) {
        for (const m of matched.inlineStyle.cssText.matchAll(VAR_RE)) varNames.add(m[1])
      }
      for (const match of matched.matchedCSSRules || []) {
        const rule = match.rule
        if (!rule || rule.origin !== 'regular') continue
        const cssText = cleanCss(rule.style?.cssText)
        if (!cssText) continue
        if (includeTokens && cssText.includes('var(--')) {
          for (const m of cssText.matchAll(VAR_RE)) varNames.add(m[1])
        }
        if (!includeStates) continue
        for (const sel of matchedSelectorsOf(match)) {
          if (!STATE_SEL_RE.test(sel)) continue
          const key = `${sel}::${cssText}`
          let entry = stateMap.get(key)
          if (!entry) {
            entry = { ids: new Set(), activeIds: new Set(), selector: sel, css: clipStr(cssText, 240) }
            stateMap.set(key, entry)
          }
          entry.ids.add(item.id)
          if (!isForced) entry.activeIds.add(item.id)
        }
      }
    }

    const baseMatched = await Promise.all(
      resolvedNodes.map((n) => cdp.send('CSS.getMatchedStylesForNode', { nodeId: n.nodeId }).catch(() => null)),
    )
    resolvedNodes.forEach((n, i) => recordMatched(n, baseMatched[i], false))

    if (includeStates) {
      const seenSig = new Set()
      const candidates = []
      const sorted = [...resolvedNodes].sort((a, b) => Number(b.interactive) - Number(a.interactive))
      for (const n of sorted) {
        if (candidates.length >= 25) break
        if (seenSig.has(n.sig)) continue
        seenSig.add(n.sig)
        candidates.push(n)
      }
      try {
        await Promise.all(
          candidates.map((n) =>
            cdp
              .send('CSS.forcePseudoState', {
                nodeId: n.nodeId,
                forcedPseudoClasses: n.focusable ? ['hover', 'focus-visible', 'active'] : ['hover', 'active'],
              })
              .catch(() => {}),
          ),
        )
        const forcedMatched = await Promise.all(
          candidates.map((n) => cdp.send('CSS.getMatchedStylesForNode', { nodeId: n.nodeId }).catch(() => null)),
        )
        candidates.forEach((n, i) => recordMatched(n, forcedMatched[i], true))
      } finally {
        await Promise.all(
          candidates.map((n) =>
            cdp.send('CSS.forcePseudoState', { nodeId: n.nodeId, forcedPseudoClasses: [] }).catch(() => {}),
          ),
        )
      }
    }

    const cssVars =
      includeTokens && varNames.size > 0
        ? await page.evaluate(([t, names]) => globalThis.__inspect.resolveVars(t, names), [target, [...varNames].sort()])
        : {}

    const states = [...stateMap.values()].map((st) => ({
      ids: [...st.ids].slice(0, 8),
      activeIds: [...st.activeIds].slice(0, 8),
      selector: st.selector,
      css: st.css,
    }))

    return { cssVars, states, keyframes: Object.fromEntries(keyframes) }
  } finally {
    await page.evaluate(() => {
      delete globalThis.__inspectVisited
    }).catch(() => {})
  }
}

const collectRootTokens = async (cdp, page) => {
  await cdp.send('DOM.getDocument', { depth: 0 })
  const varNames = new Set()
  for (const expr of ['document.documentElement', 'document.body']) {
    try {
      const { result } = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: false })
      if (!result?.objectId) continue
      const { nodeId } = await cdp.send('DOM.requestNode', { objectId: result.objectId })
      if (!nodeId) continue
      const matched = await cdp.send('CSS.getMatchedStylesForNode', { nodeId })
      for (const m of matched.matchedCSSRules || []) {
        if (m.rule?.origin !== 'regular') continue
        for (const prop of m.rule.style?.cssProperties || []) {
          if (prop.name?.startsWith('--')) varNames.add(prop.name)
        }
      }
    } catch {}
  }
  const names = [...varNames].sort()
  const cssVars =
    names.length > 0
      ? await page.evaluate((ns) => globalThis.__inspect.resolveVars(null, ns), names)
      : {}
  return { target: ':root', count: Object.keys(cssVars).length, cssVars }
}

const traceTabOrder = async (page, limit) => {
  const stops = []
  let firstSig = null
  for (let i = 0; i < limit; i++) {
    await page.keyboard.press('Tab')
    const info = await page.evaluate(() => {
      const el = document.activeElement
      if (!el || el === document.body || el === document.documentElement) {
        return { tag: el ? el.tagName.toLowerCase() : 'none', label: '', focusVisible: false, ring: 'none' }
      }
      const cs = getComputedStyle(el)
      const label = (
        el.getAttribute('aria-label') ||
        el.getAttribute('placeholder') ||
        el.getAttribute('title') ||
        el.textContent ||
        ''
      )
        .replace(/\s+/g, ' ')
        .trim()
      const hasOutline = cs.outlineStyle && cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) > 0
      const hasShadow = cs.boxShadow && cs.boxShadow !== 'none'
      const ring = hasOutline ? `outline:${cs.outlineWidth} ${cs.outlineStyle}` : hasShadow ? 'shadow' : 'none'
      const r = el.getBoundingClientRect()
      return {
        tag: el.tagName.toLowerCase(),
        role: el.getAttribute('role') || null,
        label: label.length > 48 ? `${label.slice(0, 47)}…` : label,
        focusVisible: el.matches(':focus-visible'),
        ring,
        pos: `${Math.round(r.left)},${Math.round(r.top)}`,
      }
    })
    const sig = `${info.tag}|${info.role || ''}|${info.label}|${info.pos || ''}`
    if (i > 0 && sig === firstSig) {
      stops.push({ ...info, cycled: true })
      break
    }
    if (i === 0) firstSig = sig
    stops.push(info)
  }
  return stops
}

const describeCdpNode = (node) => {
  if (!node) return '<unknown>'
  const tag = (node.localName || node.nodeName || 'unknown').toLowerCase()
  const attrs = {}
  for (let i = 0; i < (node.attributes?.length || 0); i += 2) {
    attrs[node.attributes[i]] = node.attributes[i + 1]
  }
  const id = attrs.id ? `#${attrs.id}` : ''
  const cls = attrs.class ? `.${attrs.class.trim().split(/\s+/).slice(0, 2).join('.')}` : ''
  return `<${tag}${id}${cls}>`
}

const formatMotionLine = (ev) => {
  const parts = [ev.type, ev.name, fmtDuration(ev.durationMs)]
  if (ev.easing && ev.easing !== 'linear') parts.push(ev.easing)
  else if (ev.type === 'CSSAnimation' && ev.easing === 'linear') parts.push('linear')
  if (ev.delayMs > 0) parts.push(`delay=${fmtDuration(ev.delayMs)}`)
  if (ev.iterations === 'infinite') parts.push('infinite [GPU-loop]')
  else if (ev.iterations && ev.iterations !== 1) parts.push(`${ev.iterations}x`)
  if (ev.fill && ev.fill !== 'none') parts.push(ev.fill)
  if (ev.timeline) parts.push(`timeline=${ev.timeline}`)
  return `[${ev.phase}] ${parts.join(' ')} on ${ev.target}`
}

const formatText = (out) => {
  const lines = []
  const m = out.meta
  lines.push(
    `[inspect] ${m.url} | viewport=${m.viewport.w}x${m.viewport.h} scroll=${m.scroll.w}x${m.scroll.h} dpr=${m.dpr} | ${out.elapsedMs}ms`,
  )
  if (out.fonts) {
    const loadedStr = out.fonts.loaded.map((f) => `${f.family}(${f.weights.join(',')})`).join(', ')
    const failedStr = out.fonts.failed.length ? ` | failed=${out.fonts.failed.join(', ')}` : ''
    lines.push(`[fonts] ${loadedStr || 'system-only'}${failedStr}`)
  }
  if (out.errors?.length) {
    lines.push(`\n## Errors (${out.errors.length})`)
    for (const err of out.errors) lines.push(`  - ${err}`)
  }
  if (out.stepResults.length > 0) {
    lines.push('\n## Step evals')
    for (const r of out.stepResults) {
      lines.push(`- ${r.step} => ${JSON.stringify(r.value)}`)
    }
  }
  if (out.outline) {
    lines.push('\n## Outline')
    lines.push(typeof out.outline === 'string' ? out.outline : JSON.stringify(out.outline))
  }
  if (out.finds.length > 0) {
    for (const f of out.finds) {
      lines.push(`\n## Find: ${f.query} (${f.matches.length})`)
      for (const item of f.matches) {
        const parts = [item.id, `<${item.tag}>`]
        if (item.role) parts.push(`role=${item.role}`)
        if (item.label) parts.push(`label="${item.label}"`)
        if (item.text) parts.push(`text="${item.text}"`)
        parts.push(`${item.rect.x},${item.rect.y} ${item.rect.w}x${item.rect.h}`)
        lines.push(`  ${parts.join(' ')}`)
      }
    }
  }
  for (const n of out.nodes) {
    lines.push(`\n## Node: ${n.target}`)
    if (n.result.error) {
      lines.push(`ERROR: ${n.result.error}`)
      continue
    }
    const nm = n.result.meta
    lines.push(
      `meta: id=${nm.id} <${nm.tag}>${nm.role ? ` role=${nm.role}` : ''} rect=${nm.rect.x},${nm.rect.y} ${nm.rect.w}x${nm.rect.h} nodes=${n.result.nodeCount}${n.result.truncated ? ' (truncated)' : ''}`,
    )
    lines.push(n.result.tree)
    if (n.result.tokens) {
      const t = n.result.tokens
      const vars = Object.entries(t.cssVars || {})
      if (vars.length > 0) lines.push(`cssVars: ${vars.map(([k, v]) => `${k}=${v}`).join('; ')}`)
      if (t.colors?.length) lines.push(`colors: ${t.colors.join(', ')}`)
      if (t.typography?.length) lines.push(`typography: ${t.typography.join(' | ')}`)
      if (t.radii?.length) lines.push(`radii: ${t.radii.join(', ')}`)
      if (t.shadows?.length) lines.push(`shadows: ${t.shadows.join(' | ')}`)
    }
    const kfEntries = Object.entries(n.result.keyframes || {})
    if (kfEntries.length > 0) {
      lines.push(`keyframes (${kfEntries.length}):`)
      for (const [name, body] of kfEntries) lines.push(`  @keyframes ${name} { ${body} }`)
    }
    if (n.result.states?.length) {
      lines.push(`states (${n.result.states.length}):`)
      for (const st of n.result.states) {
        const active = st.activeIds?.length ? ` active=[${st.activeIds.join(',')}]` : ''
        lines.push(`  [${st.ids.join(',')}]${active} ${st.selector} { ${st.css} }`)
      }
    }
  }
  if (out.motion) {
    const { captured, declared, keyframes, reducedMotionRules, reducedMotionActive } = out.motion
    const heading = []
    if (captured?.length) heading.push(`${captured.length} captured`)
    if (declared?.length) heading.push(`${declared.length} declared`)
    lines.push(`\n## Motion${heading.length ? ` (${heading.join(', ')})` : ''}`)
    if (captured?.length) {
      lines.push('  captured:')
      for (const ev of captured) lines.push(`    - ${formatMotionLine(ev)}`)
    } else if (out.motion.full) {
      lines.push('  captured: none')
    }
    if (declared?.length) {
      lines.push('  declared:')
      for (const d of declared) {
        const attrs = []
        if (d.transition) attrs.push(`transition=${d.transition}`)
        if (d.animation) attrs.push(`animation=${d.animation}${d.infinite ? ' [GPU-loop]' : ''}`)
        if (d.timeline) attrs.push(`timeline=${d.timeline}`)
        if (d.range) attrs.push(`range=${d.range}`)
        lines.push(`    - ${d.target}: ${attrs.join(' | ')}`)
      }
    }
    const kfEntries = Object.entries(keyframes || {})
    if (kfEntries.length > 0) {
      lines.push(`  keyframes (${kfEntries.length}):`)
      for (const [name, body] of kfEntries) lines.push(`    @keyframes ${name} { ${body} }`)
    }
    if (out.motion.full) {
      lines.push(`  prefers-reduced-motion: ${reducedMotionActive ? 'reduce (active)' : 'no-preference'} | rules=${reducedMotionRules?.length || 0}`)
      for (const r of reducedMotionRules || []) lines.push(`    ${r}`)
    }
  }
  for (const tm of out.textMetrics || []) {
    lines.push(`\n## Text: ${tm.target}`)
    if (tm.result.error) {
      lines.push(`ERROR: ${tm.result.error}`)
      continue
    }
    for (const item of tm.result.items) {
      const ov = item.overflow ? ` OVERFLOW=${item.overflow}` : ''
      const rules = item.rules.length ? ` [${item.rules.join(' ')}]` : ''
      const textOut = item.wrapped ? JSON.stringify(item.wrapped) : `"${item.text}"`
      lines.push(`  <${item.tag}> ${item.w}x${item.h} lines=${item.lines}${ov} ${item.font}${rules} ${textOut}`)
    }
  }
  if (out.audit !== null && out.audit !== undefined) {
    lines.push(`\n## Audit (${out.audit.length} issue${out.audit.length === 1 ? '' : 's'})`)
    if (out.audit.length === 0) {
      lines.push('  clean')
    } else {
      for (const f of out.audit) lines.push(`  - ${f}`)
    }
  }
  if (out.tokens) {
    lines.push(`\n## Tokens (${out.tokens.count})`)
    for (const [k, v] of Object.entries(out.tokens.cssVars || {})) {
      lines.push(`  ${k}: ${v}`)
    }
  }
  if (out.screenshots.length > 0) {
    lines.push('\n## Screenshots')
    for (const s of out.screenshots) {
      lines.push(`  ${s.kind}: ${s.path}${s.rect ? ` (${s.rect})` : ''}`)
    }
  }
  if (out.tabOrder?.length) {
    lines.push(`\n## Tab order (${out.tabOrder.length})`)
    out.tabOrder.forEach((s, i) => {
      const role = s.role ? ` role=${s.role}` : ''
      const fv = s.focusVisible ? 'focus-visible' : 'no-focus-visible'
      const cycle = s.cycled ? ' (cycled)' : ''
      lines.push(`  ${i + 1}. <${s.tag}>${role} "${s.label}" [${fv}, ${s.ring}]${cycle}`)
    })
  }
  return lines.join('\n')
}

const main = async () => {
  const started = Date.now()
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      viewport: { type: 'string', default: '1440x1000' },
      dpr: { type: 'string', default: '1' },
      'color-scheme': { type: 'string' },
      'reduced-motion': { type: 'boolean', default: false },
      'wait-for': { type: 'string' },
      cookie: { type: 'string', multiple: true, default: [] },
      'storage-state': { type: 'string' },
      'save-storage-state': { type: 'string' },
      step: { type: 'string', multiple: true, default: [] },
      outline: { type: 'boolean', default: false },
      'outline-root': { type: 'string' },
      'max-depth': { type: 'string' },
      'max-nodes': { type: 'string' },
      find: { type: 'string', multiple: true, default: [] },
      node: { type: 'string', multiple: true, default: [] },
      text: { type: 'string', multiple: true, default: [] },
      motion: { type: 'boolean', default: false },
      audit: { type: 'boolean', default: false },
      'no-states': { type: 'boolean', default: false },
      'no-tokens': { type: 'boolean', default: false },
      tokens: { type: 'boolean', default: false },
      screenshot: { type: 'string' },
      'full-page': { type: 'boolean', default: false },
      crop: { type: 'string', multiple: true, default: [] },
      pad: { type: 'string', default: '8' },
      'tab-order': { type: 'string' },
      timeout: { type: 'string', default: '15000' },
      'step-timeout': { type: 'string', default: '5000' },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  })

  if (values.help || positionals.length === 0) {
    console.log(USAGE)
    process.exit(values.help ? 0 : 1)
  }

  const url = positionals[0]
  const viewport = parseViewport(values.viewport)
  const dpr = Number(values.dpr)
  const pad = Number(values.pad)
  const timeout = Number(values.timeout)
  const stepTimeout = Number(values['step-timeout'])
  const colorScheme = values['color-scheme']
  if (colorScheme && colorScheme !== 'light' && colorScheme !== 'dark') {
    throw new Error(`Invalid --color-scheme "${colorScheme}" (expected light or dark)`)
  }
  const tabOrderLimit = values['tab-order'] ? Number(values['tab-order']) : 0
  const maxDepth = values['max-depth'] ? Number(values['max-depth']) : undefined
  const maxNodes = values['max-nodes'] ? Number(values['max-nodes']) : undefined
  const executablePath = findChromium()

  const browser = await chromium.launch({
    executablePath,
    headless: true,
    args: ['--disable-dev-shm-usage'],
  })

  try {
    const context = await browser.newContext({
      viewport,
      deviceScaleFactor: dpr,
      ...(colorScheme ? { colorScheme } : {}),
      ...(values['reduced-motion'] ? { reducedMotion: 'reduce' } : {}),
      ...(values['storage-state'] ? { storageState: values['storage-state'] } : {}),
    })

    if (values.cookie.length > 0) {
      const origin = new URL(url).origin
      await context.addCookies(
        values.cookie.map((raw) => {
          const [name, value] = splitPair(raw, '--cookie')
          return { name, value, url: origin }
        }),
      )
    }

    const page = await context.newPage()
    page.setDefaultTimeout(timeout)

    const cdp = await context.newCDPSession(page)
    await cdp.send('DOM.enable')
    await cdp.send('CSS.enable')
    await cdp.send('Animation.enable')

    let motionPhase = 'load'
    const capturedAnims = []
    const describeTasks = []

    cdp.on('Animation.animationStarted', ({ animation }) => {
      if (!motionPhase) return
      const src = animation.source || {}
      const tl = animation.viewOrScrollTimeline
      if (!tl && (src.duration || 0) < 0.5 && (src.delay || 0) < 0.5) return
      const kfEasing = src.keyframesRule?.keyframes?.[0]?.easing
      const easing = animation.type === 'CSSAnimation' && src.easing === 'linear' && kfEasing ? kfEasing : src.easing || 'linear'
      const rawIter = src.iterations
      const iterations = rawIter === 0 || rawIter === null || rawIter === undefined || !Number.isFinite(rawIter) ? 'infinite' : rawIter
      const timeline = tl ? `${tl.axis || 'block'}${tl.startOffset !== undefined ? `(${tl.startOffset}..${tl.endOffset})` : ''}` : null
      const record = {
        phase: motionPhase,
        type: animation.type,
        name: animation.name || '(unnamed)',
        durationMs: Math.round((src.duration || 0) * 10) / 10,
        delayMs: Math.round((src.delay || 0) * 10) / 10,
        easing,
        iterations,
        fill: src.fill || 'none',
        timeline,
        target: '<unknown>',
      }
      capturedAnims.push(record)
      if (src.backendNodeId) {
        describeTasks.push(
          cdp
            .send('DOM.describeNode', { backendNodeId: src.backendNodeId })
            .then(({ node }) => {
              record.target = describeCdpNode(node)
            })
            .catch(() => {}),
        )
      }
    })

    const errors = []
    page.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(`console.error: ${msg.text().slice(0, 200)}`)
    })
    page.on('pageerror', (err) => {
      errors.push(`pageerror: ${err.message.slice(0, 200)}`)
    })
    page.on('response', (res) => {
      if (res.status() >= 400) errors.push(`http ${res.status()}: ${res.url()}`)
    })

    await page.goto(url, { waitUntil: 'domcontentloaded', timeout })
    await page.waitForLoadState('networkidle', { timeout: Math.min(timeout, 4000) }).catch(() => {})
    if (values['wait-for']) {
      await page.locator(values['wait-for']).first().waitFor({ state: 'visible', timeout })
    }
    await page.evaluate(() => document.fonts.ready)

    const stepResults = []
    for (let i = 0; i < values.step.length; i++) {
      const rawStep = values.step[i]
      motionPhase = `step ${i + 1}: ${rawStep}`
      const res = await runStep(page, rawStep, stepTimeout)
      if (res && res.value !== undefined) stepResults.push(res)
    }
    if (values.step.length > 0) {
      await page.evaluate(() => document.fonts.ready)
    }

    // Stop motion capture before extraction so CSS.forcePseudoState does not record synthetic transitions.
    motionPhase = null
    await Promise.all(describeTasks)

    if (values['save-storage-state']) {
      fs.mkdirSync(path.dirname(path.resolve(values['save-storage-state'])), { recursive: true })
      await context.storageState({ path: values['save-storage-state'] })
    }

    const meta = await page.evaluate(installBrowserHelpers)
    const fonts = await collectLoadedFonts(page)

    const wantDefaultOutline =
      !values.outline &&
      values.find.length === 0 &&
      values.node.length === 0 &&
      values.text.length === 0 &&
      !values.motion &&
      !values.audit &&
      !values.tokens &&
      !values.screenshot &&
      values.crop.length === 0 &&
      tabOrderLimit === 0

    let outline = null
    if (values.outline || wantDefaultOutline) {
      const opts = {}
      if (values['outline-root']) opts.root = values['outline-root']
      if (maxDepth !== undefined) opts.maxDepth = maxDepth
      if (maxNodes !== undefined) opts.maxNodes = maxNodes
      outline = await page.evaluate((o) => globalThis.__inspect.outline(o), opts)
    }

    const finds = []
    for (const query of values.find) {
      const matches = await page.evaluate((q) => globalThis.__inspect.find(q), query)
      finds.push({ query, matches })
    }

    const nodes = []
    const allKeyframes = new Map()
    for (const target of values.node) {
      const opts = {}
      if (maxDepth !== undefined) opts.maxDepth = maxDepth
      if (maxNodes !== undefined) opts.maxNodes = maxNodes
      const base = await page.evaluate(([t, o]) => globalThis.__inspect.nodeTree(t, o), [target, opts])
      if (base.error) {
        nodes.push({ target, result: base })
        continue
      }
      const includeStates = !values['no-states']
      const includeTokens = !values['no-tokens']
      const cdpData = await collectCdpNodeData(cdp, page, target, base.visitedMeta, { includeStates, includeTokens })
      for (const [k, v] of Object.entries(cdpData.keyframes)) allKeyframes.set(k, v)
      const result = {
        meta: base.meta,
        tree: base.tree,
        nodeCount: base.nodeCount,
        truncated: base.truncated,
        ...(includeTokens ? { tokens: { cssVars: cdpData.cssVars, ...base.usage } } : {}),
        ...(Object.keys(cdpData.keyframes).length > 0 ? { keyframes: cdpData.keyframes } : {}),
        ...(includeStates ? { states: cdpData.states } : {}),
      }
      nodes.push({ target, result })
    }

    const stepCaptured = capturedAnims.filter((a) => a.phase !== 'load')
    let motion = null
    if (values.motion || stepCaptured.length > 0) {
      const inv = await page.evaluate(() => globalThis.__inspect.collectMotionInventory())
      for (const [k, v] of Object.entries(inv.keyframes)) {
        if (!allKeyframes.has(k)) allKeyframes.set(k, v)
      }
      const relevantAnims = values.motion ? capturedAnims : stepCaptured
      const relevantKfNames = new Set()
      for (const ev of relevantAnims) {
        if (ev.type === 'CSSAnimation' && ev.name) relevantKfNames.add(ev.name)
      }
      if (values.motion) {
        for (const name of inv.usedKeyframeNames) relevantKfNames.add(name)
      }
      const keyframes = {}
      for (const name of [...relevantKfNames].sort()) {
        if (allKeyframes.has(name)) keyframes[name] = allKeyframes.get(name)
      }
      motion = {
        full: values.motion,
        captured: relevantAnims,
        ...(values.motion ? { declared: inv.declared } : {}),
        keyframes,
        ...(values.motion
          ? { reducedMotionActive: inv.reducedMotionActive, reducedMotionRules: inv.reducedMotionRules }
          : {}),
      }
    }

    const textMetrics = []
    for (const target of values.text) {
      const result = await page.evaluate((t) => globalThis.__inspect.textMetrics(t), target)
      textMetrics.push({ target, result })
    }

    const audit = values.audit ? await page.evaluate(() => globalThis.__inspect.visualAudit()) : null
    const tokens = values.tokens ? await collectRootTokens(cdp, page) : null

    const screenshots = []
    if (values.screenshot) {
      const outPath = path.resolve(values.screenshot)
      fs.mkdirSync(path.dirname(outPath), { recursive: true })
      await page.screenshot({ path: outPath, fullPage: values['full-page'] })
      screenshots.push({ kind: values['full-page'] ? 'full-page' : 'viewport', path: outPath })
    }

    for (const rawCrop of values.crop) {
      const [target, rawOut] = splitPair(rawCrop, '--crop')
      const outPath = path.resolve(rawOut)
      fs.mkdirSync(path.dirname(outPath), { recursive: true })
      const rect = await page.evaluate((t) => globalThis.__inspect.cropRect(t), target)
      if (rect.error) {
        screenshots.push({ kind: `crop(${target})`, path: `ERROR: ${rect.error}` })
        continue
      }
      const x = Math.max(0, Math.floor(rect.x - pad))
      const y = Math.max(0, Math.floor(rect.y - pad))
      const maxW = Math.max(1, viewport.width - x)
      const maxH = Math.max(1, viewport.height - y)
      const width = Math.max(1, Math.min(maxW, Math.ceil(rect.x + rect.w + pad) - x))
      const height = Math.max(1, Math.min(maxH, Math.ceil(rect.y + rect.h + pad) - y))
      await page.screenshot({ path: outPath, clip: { x, y, width, height } })
      screenshots.push({ kind: `crop(${target})`, path: outPath, rect: `${width}x${height}+${x}+${y}` })
    }

    const tabOrder = tabOrderLimit > 0 ? await traceTabOrder(page, tabOrderLimit) : []

    const output = {
      meta,
      fonts,
      errors,
      elapsedMs: Date.now() - started,
      stepResults,
      outline,
      finds,
      nodes,
      motion,
      textMetrics,
      audit,
      tokens,
      screenshots,
      tabOrder,
    }

    console.log(values.json ? JSON.stringify(output, null, 2) : formatText(output))
  } finally {
    await browser.close()
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(1)
})
