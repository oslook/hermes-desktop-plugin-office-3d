// desktop/plugin.js — source of the office-3d desktop half. The Desktop app
// copies this file into ~/.hermes/desktop-plugins/office-3d/plugin.js at install.
//
// Office 3D — fake-isometric office view of the Hermes profile gateways.
// Each profile owns a desk in the WORK zone; when busy (a session is active)
// the avatar sits at the desk and its hands "type". Online-but-idle avatars
// relax in the LOUNGE zone with tea. Offline profiles are NOT drawn at all:
// their desk sits empty with a dark monitor and a dimmed name label.
//
// Rendering: 2D canvas with an isometric projection. The disk-plugin
// import whitelist forbids three.js / WebGL; only @hermes/plugin-sdk,
// react, and react/jsx-runtime may be imported. No JSX syntax.

import {
  ROUTES_AREA,
  SIDEBAR_NAV_AREA,
  STATUSBAR_AREAS,
  PALETTE_AREA,
  KEYBINDS_AREA,
  host,
  atom,
  useValue,
  useQuery,
  gatewayActivationEpoch,
  useGatewayActivationEpoch,
  profileColor,
  cn,
  EmptyState,
  ErrorState,
  Skeleton,
  ListRow,
  ToggleRow,
  SegmentedControl,
  Tip,
} from '@hermes/plugin-sdk'
import { jsx, jsxs } from 'react/jsx-runtime'
import { useEffect, useMemo, useRef, useState } from 'react'

// Route of the office page, shared by the sidebar row, the palette command and
// the status-bar chip so they can never drift apart.
const OFFICE_PATH = '/office-3d'
// The REST door follows the active backend, so cache and in-flight work must
// follow its route and activation as well. Both consumers share this hook.
function useOfficeQuery(ctx, pollSeconds) {
  const connection = useValue(host.state.connectionId)
  const profile = useValue(host.state.profile)
  const epoch = useGatewayActivationEpoch()
  const current = () => host.state.connectionId.get() === connection &&
    host.state.profile.get() === profile && gatewayActivationEpoch() === epoch
  return useQuery({
    queryKey: ['office-3d', 'state', connection, profile, epoch],
    queryFn: async () => {
      if (!current()) throw new Error('Office route changed')
      const result = await ctx.rest('/state')
      // ZEN fork: delegated subagents become extra desks. Soft-fail so an older
      // backend (no /agents) still renders the plain profile office.
      let agents = []
      try {
        const raw = await ctx.rest('/agents')
        if (Array.isArray(raw)) agents = raw.map(agentToEntry)
      } catch (err) {
        agents = []
      }
      if (!current()) throw new Error('Office route changed')
      // Only real LLM agents get desks; profiles (Hermes, Zen Pie) are not models.
      return agents
    },
    refetchInterval: () => typeof document !== 'undefined' && document.hidden ? false : pollSeconds * 1000,
    refetchOnWindowFocus: true,
  })
}

// ---------------------------------------------------------------------------
// Isometric projection helpers.
// World coordinates: x → east, y → north, z → up. Small integer units.
// ---------------------------------------------------------------------------
const ISO_X = Math.SQRT1_2 // cos(45°) ≈ 0.7071
const ISO_Y = 0.5          // classic isometric-ish tilt

function iso(x, y, z, scale) {
  const sx = (x - y) * ISO_X * scale
  const sy = ((x + y) * ISO_Y - z) * scale
  return [sx, sy]
}

// ---------------------------------------------------------------------------
// Color helpers.
// ---------------------------------------------------------------------------
function hexToRgb(hex) {
  if (!hex || typeof hex !== 'string') return null
  let h = hex.trim()
  // Accept rgb()/rgba() as well as #hex. The palette mixes both — e.g. a sofa
  // base of `shade(accent, -0.4)` is an "rgb(...)" string — and when this only
  // understood #hex the whole shading chain silently no-op'd, leaving the object
  // painted in ONE flat colour (the sofa read as a plain slab for exactly this
  // reason: every face of it ended up the same rgb()).
  if (h[0] !== '#') {
    const m = /^rgba?\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)/i.exec(h)
    if (!m) return null
    const r = Math.round(parseFloat(m[1]))
    const g = Math.round(parseFloat(m[2]))
    const b = Math.round(parseFloat(m[3]))
    if ([r, g, b].some((v) => Number.isNaN(v))) return null
    return { r, g, b }
  }
  if (h.length === 4) {
    h = '#' + h[1] + h[1] + h[2] + h[2] + h[3] + h[3]
  }
  if (h.length !== 7) return null
  const r = parseInt(h.slice(1, 3), 16)
  const g = parseInt(h.slice(3, 5), 16)
  const b = parseInt(h.slice(5, 7), 16)
  if ([r, g, b].some((v) => Number.isNaN(v))) return null
  return { r, g, b }
}

function shade(hex, amount) {
  // amount: -1..1 ; negative darkens, positive lightens
  const rgb = hexToRgb(hex)
  if (!rgb) return hex
  const mix = amount >= 0 ? 255 : 0
  const t = Math.abs(amount)
  const r = Math.round(rgb.r + (mix - rgb.r) * t)
  const g = Math.round(rgb.g + (mix - rgb.g) * t)
  const b = Math.round(rgb.b + (mix - rgb.b) * t)
  return 'rgb(' + r + ', ' + g + ', ' + b + ')'
}

function rgba(hex, a) {
  const rgb = hexToRgb(hex)
  if (!rgb) return hex
  return 'rgba(' + rgb.r + ', ' + rgb.g + ', ' + rgb.b + ', ' + a + ')'
}

// Match the local Bots roster fallback while keeping profile IDs for routing.
function profileName(entry) {
  if (typeof entry.display_name === 'string' && entry.display_name.trim()) return entry.display_name.trim()
  const id = entry.profile || ''
  if (id.trim().toLowerCase() === 'default') return 'Hermes'
  return id.replace(/[-_]+/g, ' ').trim().replace(/\b\w/g, ch => ch.toUpperCase())
}

// Darken a profile-hued name ink in LIGHT mode so it stays legible on the
// near-white pill (P.pillColor). In DARK mode the raw profile color is
// already legible on the dark pill, so pass it through unchanged.
function nameInk(pcolor, P) {
  return P && P.mode === 'light' ? shade(pcolor, -0.45) : pcolor
}


// ---------------------------------------------------------------------------
// ZEN fork: agent entries. One delegated subagent session = one desk.
// ---------------------------------------------------------------------------
const MODEL_HUES = [
  ['claude', '#e8825a'], ['kimi', '#4f9dff'], ['moonshot', '#4f9dff'],
  ['glm', '#2fd0a4'], ['nemotron', '#8fd11f'], ['deepseek', '#7b8cff'],
  ['gemini', '#b58cff'], ['solar', '#ffb347'], ['qwen', '#ff6fa0'],
  ['minimax', '#ff5f5f'],
]
function modelColor(model) {
  const m = String(model || '').toLowerCase()
  for (const [key, hex] of MODEL_HUES) if (m.includes(key)) return hex
  return '#9aa7b8'
}
function shortModel(model) {
  const base = String(model || 'unknown').split('/').pop().replace(/:free$/, '')
  return base.length > 24 ? base.slice(0, 23) + '…' : base
}
function entryColor(entry, fallback) {
  if (entry && entry.kind === 'agent') return modelColor(entry.model)
  return profileColor(entry.profile) || fallback
}
function formatWork(ms) {
  if (!Number.isFinite(ms) || ms < 0) ms = 0
  const sec = Math.floor(ms / 1000)
  if (sec < 60) return sec + 's'
  const min = Math.floor(sec / 60)
  if (min < 10) return min + 'm' + String(sec % 60).padStart(2, '0') + 's'
  if (min < 60) return min + 'm'
  return Math.floor(min / 60) + 'h' + String(min % 60).padStart(2, '0') + 'm'
}
function agentToEntry(a) {
  const title = a.title || 'Agent'
  return {
    kind: 'agent',
    profile: 'agent:' + a.id,
    parent_profile: a.parent_profile,
    display_name: title,
    note: a.note || '',
    model: a.model,
    online: true,
    busy: !!a.working,
    state: a.working ? 'working' : 'done',
    idle_since: a.working ? null : (a.last_activity_at || a.ended_at || null),
    started_at: a.started_at,
    ended_at: a.ended_at || a.last_activity_at || null,
    active_sessions: 0, open_sessions: 0, active_agents: 0,
    tokens_total: Number(a.tokens) || 0,
    cost_total: Number(a.cost) || 0,
    tool_calls: Number(a.tool_calls) || 0,
    slot: a.slot || '',
    main: !!a.main,
    err: !!a.err,
    last_activity_at: a.last_activity_at || null,
  }
}
// Time at the PC: live for a working agent, frozen at the last activity once done.
function agentWorkMs(entry, nowMs) {
  if (!entry || entry.started_at == null) return null
  const end = entry.busy ? nowMs : (entry.ended_at != null ? entry.ended_at * 1000 : nowMs)
  return Math.max(0, end - entry.started_at * 1000)
}
// Extra pill lines for an agent, nearest-to-name first.
function agentLines(entry, compact) {
  if (!entry || entry.kind !== 'agent') return []
  const now = Date.now()
  const work = agentWorkMs(entry, now)
  if (compact && !entry.busy) {
    const ago = entry.idle_since != null ? formatIdle(now - entry.idle_since * 1000).replace('idle ', '') : ''
    return [shortModel(entry.model) + (ago ? ' · ' + ago + ' ago' : '')]
  }
  const lines = [shortModel(entry.model)]
  if (entry.busy) lines.push('⏱ ' + formatWork(work))
  else {
    const ago = entry.idle_since != null ? formatIdle(now - entry.idle_since * 1000).replace('idle ', '') : ''
    lines.push('worked ' + formatWork(work) + (ago ? ' · ' + ago + ' ago' : ''))
  }
  return lines
}
function drawAgentLines(c, entry, cx, yAbove, fontPx, P, pcolor, compact) {
  const lines = agentLines(entry, compact)
  c.font = fontPx + 'px system-ui, -apple-system, "Segoe UI", sans-serif'
  // Stack on the name pill where it actually landed (it may have dodged upward),
  // so the model/timer lines never slide under a neighbour's pills.
  const last = LBL[LBL.length - 1]
  if (last && last.cx === cx) yAbove = Math.min(yAbove, last.y - last.h / 2 - (fontPx + 4) / 2 - 1)
  let y = yAbove + (fontPx + 3)
  lines.forEach((ln, i) => {
    y = drawNameBadge(c, ln, cx, y - (fontPx + 3), {
      fontPx,
      textColor: i === 0 ? nameInk(pcolor, P) : (P.mode === 'light' ? '#3a3f45' : '#d6dde8'),
      borderColor: P.pillBorder,
      pillColor: P.pillColor,
      dotColor: null,
    })
  })
  if (entry && entry.kind === 'agent') {
    const frac = Math.min(1, (entry.tokens_total || 0) / 250000)
    const wob = frac > 0.85 ? Math.sin(Date.now() / 60) * 1.5 : 0
    const bx = cx - 17 + wob, by = y - (fontPx + 3) + 1
    c.save()
    c.fillStyle = 'rgba(8,10,14,0.85)'; c.fillRect(bx - 1, by - 3, 36, 6)
    c.fillStyle = frac > 0.85 ? '#ff5f6d' : frac > 0.6 ? '#ffc371' : '#7dffb0'
    c.fillRect(bx, by - 2, 34 * Math.max(0.04, frac), 4)
    c.restore()
  }
}

// Format elapsed idle duration compactly.
// <60s  -> "idle 45s"
// <60m  -> "idle 12m"
// else  -> "idle 2h3m"
function formatIdle(elapsedMs) {
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0) elapsedMs = 0
  const totalSec = Math.floor(elapsedMs / 1000)
  if (totalSec < 60) return 'idle ' + totalSec + 's'
  const totalMin = Math.floor(totalSec / 60)
  if (totalMin < 60) return 'idle ' + totalMin + 'm'
  const h = Math.floor(totalMin / 60)
  const m = totalMin % 60
  return 'idle ' + h + 'h' + m + 'm'
}

// Format a large token count compactly: 1234 -> "1.2k", 1_500_000 -> "1.5M",
// 1_200_000_000 -> "1.2B". Values <1000 render as-is.
function formatCompact(n) {
  if (!Number.isFinite(n)) return '0'
  const abs = Math.abs(n)
  if (abs < 1000) return String(Math.trunc(n))
  const units = [
    { v: 1e9, s: 'B' },
    { v: 1e6, s: 'M' },
    { v: 1e3, s: 'k' },
  ]
  for (const u of units) {
    if (abs >= u.v) {
      const q = n / u.v
      // 1 decimal, but drop trailing ".0"
      const s = (Math.round(q * 10) / 10).toFixed(1)
      return (s.endsWith('.0') ? s.slice(0, -2) : s) + u.s
    }
  }
  return String(Math.trunc(n))
}

// Draw text with a subtle dark stroke/shadow behind it so it stays legible
// over the floor. Assumes caller has already set font, textAlign, and fillStyle.
function drawTextWithHalo(c, text, x, y) {
  const prevLineWidth = c.lineWidth
  const prevStroke = c.strokeStyle
  const prevJoin = c.lineJoin
  const prevMiter = c.miterLimit
  c.lineWidth = 3
  c.strokeStyle = 'rgba(0, 0, 0, 0.55)'
  c.lineJoin = 'round'
  c.miterLimit = 2
  c.strokeText(text, x, y)
  c.lineWidth = prevLineWidth
  c.strokeStyle = prevStroke
  c.lineJoin = prevJoin
  c.miterLimit = prevMiter
  c.fillText(text, x, y)
}

// Draw a pill-shaped background badge behind a name label so it stays
// legible over the isometric floor regardless of underlying colors.
//
// Convention: the canvas context is already scale(dpr, dpr) transformed
// in drawFrame(), so all other draw code in this file uses raw CSS-pixel
// units (font "10px ...", lineWidth 1, etc.). We follow the same
// convention here — no explicit dpr multipliers — so the badge scales
// with the rest of the scene automatically.
//
// Caller MUST have already set c.font and c.textAlign = 'center'.
// opts: { fontPx, textColor, borderColor?, dotColor? }
// ZEN fork: every pill is pushed up until it clears the pills already drawn this frame.
const LBL = []
function drawNameBadge(c, text, cx, y, opts) {
  const fontPx = opts && opts.fontPx ? opts.fontPx : 10
  const padX = 5
  const padY = 2
  const textW = c.measureText(text).width
  const dotR = opts && opts.dotColor ? fontPx * 0.28 : 0
  const dotGap = dotR > 0 ? dotR + 3 : 0
  const innerW = textW + dotGap
  const width = innerW + padX * 2
  const height = fontPx + padY * 2
  if (!(opts && opts.noDodge)) {
    for (let k = 0; k < 14; k++) {
      const hit = LBL.find((r) => Math.abs(r.cx - cx) < (r.w + width) / 2 && Math.abs(r.y - y) < (r.h + height) / 2 - 2)
      if (!hit) break
      y = hit.y - (hit.h + height) / 2 - 1
    }
    LBL.push({ cx, y, w: width, h: height })
  }
  const rectX = cx - width / 2
  const rectY = y - height / 2
  const r = height / 2

  // Rounded-rect pill path (inline; no helper exists in this file).
  c.beginPath()
  c.moveTo(rectX + r, rectY)
  c.lineTo(rectX + width - r, rectY)
  c.arcTo(rectX + width, rectY, rectX + width, rectY + r, r)
  c.lineTo(rectX + width, rectY + height - r)
  c.arcTo(rectX + width, rectY + height, rectX + width - r, rectY + height, r)
  c.lineTo(rectX + r, rectY + height)
  c.arcTo(rectX, rectY + height, rectX, rectY + height - r, r)
  c.lineTo(rectX, rectY + r)
  c.arcTo(rectX, rectY, rectX + r, rectY, r)
  c.closePath()

  c.fillStyle = (opts && opts.pillColor) ? opts.pillColor : 'rgba(8, 10, 14, 0.9)'
  c.fill()
  if (opts && opts.borderColor) {
    const prevLW = c.lineWidth
    const prevSS = c.strokeStyle
    c.lineWidth = 1
    c.strokeStyle = opts.borderColor
    c.stroke()
    c.lineWidth = prevLW
    c.strokeStyle = prevSS
  }

  // Optional identity dot on the left inside the pill.
  let textCX = cx
  if (dotR > 0) {
    const dotCX = rectX + padX + dotR
    const dotCY = rectY + height / 2
    const prevFS = c.fillStyle
    c.beginPath()
    c.arc(dotCX, dotCY, dotR, 0, Math.PI * 2)
    c.fillStyle = opts.dotColor
    c.fill()
    c.fillStyle = prevFS
    // Nudge text right so it doesn't collide with the dot.
    textCX = cx + dotGap / 2
  }

  // Draw text last, vertically centered in the pill.
  const prevBaseline = c.textBaseline
  const prevFill = c.fillStyle
  c.textBaseline = 'middle'
  c.fillStyle = opts.textColor
  c.fillText(text, textCX, rectY + height / 2)
  c.textBaseline = prevBaseline
  c.fillStyle = prevFill
  return y // where the pill landed after dodging
}

// ---------------------------------------------------------------------------
// Iso primitives.
// ---------------------------------------------------------------------------
function drawIsoBox(c, ox, oy, x, y, z, w, d, h, scale, colors) {
  const [tlx, tly] = iso(x, y, z + h, scale)
  const [trx, try_] = iso(x + w, y, z + h, scale)
  const [brx, bry] = iso(x + w, y + d, z + h, scale)
  const [blx, bly] = iso(x, y + d, z + h, scale)

  const [tblx, tbly] = iso(x, y + d, z, scale)
  const [tbrx, tbry] = iso(x + w, y + d, z, scale)
  const [tfrx, tfry] = iso(x + w, y, z, scale)

  c.lineWidth = 1
  c.strokeStyle = colors.stroke

  // Front-right face (visible toward viewer along +x side)
  c.beginPath()
  c.moveTo(ox + trx, oy + try_)
  c.lineTo(ox + brx, oy + bry)
  c.lineTo(ox + tbrx, oy + tbry)
  c.lineTo(ox + tfrx, oy + tfry)
  c.closePath()
  c.fillStyle = colors.right
  c.fill()
  c.stroke()

  // Front-left face (+y side)
  c.beginPath()
  c.moveTo(ox + brx, oy + bry)
  c.lineTo(ox + blx, oy + bly)
  c.lineTo(ox + tblx, oy + tbly)
  c.lineTo(ox + tbrx, oy + tbry)
  c.closePath()
  c.fillStyle = colors.left
  c.fill()
  c.stroke()

  // Top face
  c.beginPath()
  c.moveTo(ox + tlx, oy + tly)
  c.lineTo(ox + trx, oy + try_)
  c.lineTo(ox + brx, oy + bry)
  c.lineTo(ox + blx, oy + bly)
  c.closePath()
  c.fillStyle = colors.top
  c.fill()
  c.stroke()
}

function drawIsoDisc(c, ox, oy, x, y, z, radius, scale, fill, stroke) {
  const [cx, cy] = iso(x, y, z, scale)
  c.save()
  c.translate(ox + cx, oy + cy)
  c.scale(1, ISO_Y / ISO_X) // squash for fake perspective
  c.beginPath()
  c.arc(0, 0, radius * scale, 0, Math.PI * 2)
  c.restore()
  c.fillStyle = fill
  c.fill()
  if (stroke) {
    c.strokeStyle = stroke
    c.lineWidth = 1
    c.stroke()
  }
}

// ---------------------------------------------------------------------------
// Volumetric figure helpers.
//
// Human figures use a restrained set of upper-left-lit polygon planes. The
// cylinder/disc helpers remain unchanged for furniture and cups; only the
// dedicated figure helpers below draw anatomical forms. Body points stay in
// world coordinates until projected, so rendering does not alter pose geometry.
// ---------------------------------------------------------------------------

// World (x, y, z) -> absolute screen point for the frame's transform.
function screenPt(ox, oy, x, y, z, scale) {
  const [px, py] = iso(x, y, z, scale)
  return [ox + px, oy + py]
}

function fillEllipse(c, cx, cy, rx, ry, style) {
  if (!(rx > 0)) return
  c.save()
  c.translate(cx, cy)
  c.scale(1, ry / rx)
  c.beginPath()
  c.arc(0, 0, rx, 0, Math.PI * 2)
  c.restore()
  c.fillStyle = style
  c.fill()
}

// Soft elliptical contact shadow on the ground under a figure — the single
// cheapest cue that a body is standing on the floor rather than floating.
function softShadow(c, ox, oy, x, y, rWorld, scale, ink, aMax) {
  const [cx, cy] = screenPt(ox, oy, x, y, 0.012, scale)
  const rx = rWorld * scale
  if (!(rx > 0.5)) return
  const ry = rx * (ISO_Y / ISO_X)
  const rgb = hexToRgb(ink) || { r: 0, g: 0, b: 0 }
  const col = (a) => 'rgba(' + rgb.r + ', ' + rgb.g + ', ' + rgb.b + ', ' + a + ')'
  const g = c.createRadialGradient(cx, cy, 0, cx, cy, rx)
  g.addColorStop(0, col(aMax))
  g.addColorStop(0.55, col(aMax * 0.5))
  g.addColorStop(1, col(0))
  c.save()
  c.translate(cx, cy)
  c.scale(1, ry / rx)
  c.beginPath()
  c.arc(0, 0, rx, 0, Math.PI * 2)
  c.restore()
  c.fillStyle = g
  c.fill()
}

// Vertical cylinder from z0 (bottom) to z1 (top), centred on (x, y). Rounded
// caps + a left-lit side wall read as a limb/torso, unlike a hard box.
function drawCylinder(c, ox, oy, x, y, z0, z1, r, scale, base) {
  const rx = r * scale
  if (!(rx > 0.4)) return
  const [cx, yTop] = screenPt(ox, oy, x, y, z1, scale)
  const [, yBot] = screenPt(ox, oy, x, y, z0, scale)
  const ry = rx * (ISO_Y / ISO_X)
  // Bottom cap (in shadow) — its front half peeks below the body.
  fillEllipse(c, cx, yBot, rx, ry, shade(base, -0.34))
  // Side wall: highlight band just left of centre, deep shadow on the right.
  const g = c.createLinearGradient(cx - rx, 0, cx + rx, 0)
  g.addColorStop(0.0, shade(base, -0.20))
  g.addColorStop(0.28, shade(base, 0.20))
  g.addColorStop(0.60, shade(base, 0.0))
  g.addColorStop(1.0, shade(base, -0.42))
  c.fillStyle = g
  c.fillRect(cx - rx, yTop, rx * 2, Math.max(0, yBot - yTop))
  // Top cap: rim-lit like a surface facing the light.
  const gt = c.createLinearGradient(cx - rx, yTop - ry, cx + rx, yTop + ry)
  gt.addColorStop(0, shade(base, 0.34))
  gt.addColorStop(1, shade(base, 0.02))
  fillEllipse(c, cx, yTop, rx, ry, gt)
}

// An isometric box with per-face GRADIENTS and only the lit top-front edges
// highlighted, instead of flat fills plus a hard 1px outline all the way round —
// that outline is what made the furniture read as a wireframe toy. Light comes
// from the upper-left, as everywhere else in this scene.
function drawIsoBoxSoft(c, ox, oy, x, y, z, w, d, h, scale, base, opts) {
  const o = opts || {}
  const [tlx, tly] = iso(x, y, z + h, scale)
  const [trx, trY] = iso(x + w, y, z + h, scale)
  const [brx, bry] = iso(x + w, y + d, z + h, scale)
  const [blx, bly] = iso(x, y + d, z + h, scale)
  const [tblx, tbly] = iso(x, y + d, z, scale)
  const [tbrx, tbry] = iso(x + w, y + d, z, scale)
  const [tfrx, tfry] = iso(x + w, y, z, scale)
  const ax = (v) => ox + v

  // Right face (+x): brightest along its top edge, falling off toward the floor.
  const gr = c.createLinearGradient(0, oy + trY, 0, oy + tbry)
  gr.addColorStop(0, shade(base, -0.12))
  gr.addColorStop(1, shade(base, -0.44))
  c.beginPath()
  c.moveTo(ax(trx), oy + trY)
  c.lineTo(ax(brx), oy + bry)
  c.lineTo(ax(tbrx), oy + tbry)
  c.lineTo(ax(tfrx), oy + tfry)
  c.closePath()
  c.fillStyle = gr
  c.fill()

  // Left face (+y): the shaded side, darkest at the bottom.
  const gl = c.createLinearGradient(0, oy + bly, 0, oy + tbly)
  gl.addColorStop(0, shade(base, -0.36))
  gl.addColorStop(1, shade(base, -0.06))
  c.beginPath()
  c.moveTo(ax(brx), oy + bry)
  c.lineTo(ax(blx), oy + bly)
  c.lineTo(ax(tblx), oy + tbly)
  c.lineTo(ax(tbrx), oy + tbry)
  c.closePath()
  c.fillStyle = gl
  c.fill()

  // Top face: lit from the far corner, easing off toward the viewer.
  const lift = o.top == null ? 0.26 : o.top
  const gt = c.createLinearGradient(ax(tlx), oy + tly, ax(brx), oy + bry)
  gt.addColorStop(0, shade(base, lift))
  gt.addColorStop(1, shade(base, lift - 0.20))
  c.beginPath()
  c.moveTo(ax(tlx), oy + tly)
  c.lineTo(ax(trx), oy + trY)
  c.lineTo(ax(brx), oy + bry)
  c.lineTo(ax(blx), oy + bly)
  c.closePath()
  c.fillStyle = gt
  c.fill()

  // Edge light on the two top-front edges only — the rim a real object catches
  // from above, rather than an outline everywhere.
  if (o.edge !== false) {
    c.save()
    c.strokeStyle = 'rgba(255, 255, 255, ' +
      (o.edgeAlpha == null ? 0.12 : o.edgeAlpha) + ')'
    c.lineWidth = 1
    c.beginPath()
    c.moveTo(ax(tlx), oy + tly)
    c.lineTo(ax(trx), oy + trY)
    c.lineTo(ax(brx), oy + bry)
    c.stroke()
    c.restore()
  }
}

// A horizontal disc with a radial gradient: cushion tops, plinths, tabletops.
function drawIsoDiscSoft(c, ox, oy, x, y, z, radius, scale, base, opts) {
  const o = opts || {}
  const [cx, cy] = screenPt(ox, oy, x, y, z, scale)
  const rx = radius * scale
  if (!(rx > 0.4)) return
  const ry = rx * (ISO_Y / ISO_X)
  const lift = o.top == null ? 0.22 : o.top
  const g = c.createRadialGradient(
    cx - rx * 0.30, cy - ry * 0.30, rx * 0.10,
    cx, cy, rx,
  )
  g.addColorStop(0, shade(base, lift))
  g.addColorStop(1, shade(base, -0.20))
  fillEllipse(c, cx, cy, rx, ry, g)
}

// A limb segment (arm/leg): round-capped stroke plus a thin lit highlight so
// the stroke reads as a cylinder rather than a flat ribbon. `bend` nudges the
// control point (px) to suggest an elbow/knee.
// Human-only faceted primitives. Furniture keeps its original cylinder/box helpers.
function figurePoly(c, points, ink) {
  c.beginPath(); points.forEach((p,i)=>i?c.lineTo(...p):c.moveTo(...p))
  c.closePath(); c.fillStyle=ink; c.fill()
}
function drawLimb(c, p0, p1, width, base, bend) {
  if (!(width > 0.5)) return
  const dx=p1[0]-p0[0],dy=p1[1]-p0[1],len=Math.hypot(dx,dy)||1
  const n=[-dy/len,dx/len],u=[dx/len,dy/len]
  const at=(p,w,t=0)=>[p[0]+n[0]*w+u[0]*t,p[1]+n[1]*w+u[1]*t]
  const a=at(p0,width*.50,-width*.12),b=at(p0,-width*.50,-width*.12)
  const d=at(p1,width*.34,width*.10),e=at(p1,-width*.34,width*.10)
  figurePoly(c,[a,b,e,d],shade(base,-.12))
  figurePoly(c,[a,p0,p1,d],shade(base,.12))
}
function drawPalm(c, p, width, skin, grip=false) {
  const x=p[0],y=p[1],w=width
  figurePoly(c,[[x-w*.55,y-w*.28],[x-w*.18,y-w*.52],[x+w*.45,y-w*.32],
    [x+w*.55,y+w*.18],[x+w*.10,y+w*.46],[x-w*.45,y+w*.32]],skin)
  figurePoly(c,[[x-w*.55,y-w*.28],[x-w*.18,y-w*.52],[x+w*.45,y-w*.32],
    [x+w*.10,y]],shade(skin,.12))
  if(grip)figurePoly(c,[[x-w*.5,y],[x-w*.18,y-w*.12],[x+w*.08,y+w*.12],
    [x-w*.12,y+w*.35]],shade(skin,-.16))
}
function drawFigureBand(c,ox,oy,x,y,z0,z1,r,scale,ink) {
  const a=screenPt(ox,oy,x,y,z1,scale),b=screenPt(ox,oy,x,y,z0,scale),w=r*scale
  figurePoly(c,[[a[0]-w,a[1]],[a[0]+w*.65,a[1]-w*.22],[a[0]+w,a[1]+w*.25],
    [b[0]+w*.80,b[1]],[b[0],b[1]+w*.25],[b[0]-w,b[1]]],ink)
  figurePoly(c,[[a[0]+w*.25,a[1]],[a[0]+w,a[1]+w*.25],[b[0]+w*.80,b[1]],
    [b[0]+w*.25,b[1]+w*.18]],shade(ink,-.18))
}
function drawFigureTorso(c,ox,oy,x,y,z0,z1,r,scale,cloth,pants) {
  const [cx,yt]=screenPt(ox,oy,x,y,z1,scale),[,yb]=screenPt(ox,oy,x,y,z0,scale)
  const w=r*scale,h=yb-yt
  const pt=(a,b)=>[cx+a*w,yt+b*h]
  // Trapezoidal shoulders, chest, narrower waist, seated pelvic shelf.
  figurePoly(c,[pt(-.42,-.10),pt(.42,-.10),pt(1,.10),pt(.78,.83),
    pt(.92,1.04),pt(.40,1.18),pt(-.75,1.10),pt(-.84,.78),pt(-1,.12)],cloth)
  figurePoly(c,[pt(-.42,-.10),pt(.42,-.10),pt(1,.10),pt(.15,.24),pt(-1,.12)],shade(cloth,.18))
  figurePoly(c,[pt(.15,.24),pt(1,.10),pt(.78,.83),pt(.92,1.04),pt(.30,1.10)],shade(cloth,-.20))
  figurePoly(c,[pt(-.84,.78),pt(.78,.83),pt(.92,1.04),pt(.40,1.18),pt(-.75,1.10)],pants)
}

// A shaded head: a radial-gradient sphere with the hair cut away around a face
// oval, plus (only once the head is a few px across) eyes, catch-lights and a
// mouth. `blink` in [0,1] squashes the eyes shut.
//
// `facing` is the SCREEN-space direction the face points along, because the two
// poses look in genuinely different directions:
//   [0.19, 0.98]  — nearly straight down = out at the viewer. The lounge sitter
//                   relaxes facing the room, so we see the face.
//   [0.82, -0.58] — up-right = along -y in world = at the desk. The sitter works
//                   facing the monitor, so we see the BACK of the head: the hair
//                   stays a full cap and only a sliver of cheek shows. (The
//                   viewer looks from screen-down, so "up-right" is away.)
// Facial features are only drawn when the face is turned toward the viewer;
// that single gate is what makes each pose read correctly.
// Head facing per pose, in SCREEN space (see drawHead). A unit step along world
// -y projects to (0.816, -0.577) — right and up — so the desk sitter, who faces
// the monitor, is seen from behind. The lounge sitter faces out at the viewer.
const DESK_FACING = [0.816, -0.577]
const LOUNGE_FACING = [0.19, 0.98]
const FACE_TV_MIN = 0.45

// Upright chamfered skull and jaw: broad planes, no random triangulation.
// Mouth remains at +.85r screen-y, calibrated to the actual tea rim trajectory.
function drawHead(c,cx,cy,r,opts) {
  if(!(r>.6))return
  const f=opts.facing||LOUNGE_FACING, l=Math.hypot(...f)||1,fx=f[0]/l,fy=f[1]/l
  const face=opts.face!==false&&fy>FACE_TV_MIN
  const pt=(x,y)=>[cx+x*r,cy+y*r], poly=(a,ink)=>figurePoly(c,a.map(p=>pt(...p)),ink)
  const skull=[[-.65,-.88],[.24,-1],[.77,-.66],[.94,-.12],[.78,.54],[.38,.92],[-.20,1],[-.72,.63],[-.93,.03],[-.87,-.48]]
  poly(skull,opts.hair)
  poly([[-.65,-.88],[.24,-1],[.77,-.66],[.13,-.42],[-.87,-.48]],opts.hairLit)
  if(face){
    poly([[-.66,-.34],[-.25,-.48],[.28,-.32],[.69,-.40],[.78,.23],
      [.59,.72],[.28,.96],[-.18,.98],[-.57,.69],[-.76,.16]],opts.skin)
    poly([[.48,-.35],[.69,-.40],[.78,.23],[.59,.72],[.28,.96],[.40,.41]],shade(opts.skin,-.14))
    poly([[-.66,-.34],[-.25,-.48],[.28,-.32],[.04,-.08],[-.70,.12]],shade(opts.skin,.12))
  }else{
    poly([[.77,-.66],[.94,-.12],[.78,.54],[.56,.70],[.63,.10]],opts.skin)
    poly([[.60,.29],[.75,.20],[.78,.43],[.64,.58]],shade(opts.skin,-.12))
  }
  if(r<7||!face)return
  const ex=fx*r*.26,ey=fy*r*.26,sep=r*.29*Math.min(1,Math.abs(fy))
  const blink=opts.blink==null?1:opts.blink
  for(const side of [-1,1]){
    const x=cx+ex+side*sep,y=cy+ey
    figurePoly(c,[[x-r*.09,y-r*.065*blink],[x+r*.09,y-r*.04*blink],
      [x+r*.08,y+r*.065*blink],[x-r*.085,y+r*.06*blink]],opts.eyeColor||'#1f242c')
  }
  if(r>=12)poly([[fx*.26,.37],[fx*.26-.065,.53],[fx*.26+.08,.53]],shade(opts.skin,-.12))
  c.beginPath();c.moveTo(cx+ex-r*.15,cy+r*.85);c.lineTo(cx+ex+r*.15,cy+r*.85)
  c.strokeStyle=shade(opts.skinShadow||opts.skin,-.30);c.lineWidth=Math.max(.7,r*.035);c.lineCap='butt';c.stroke()
}

// ---------------------------------------------------------------------------
// Scene layout.
//
// The desk grid is DERIVED from the number of profiles: a fixed 3-column grid
// pushed the 7th desk outside the work floor (y=6.9 > the 6.5-deep floor), so
// the office overflowed as soon as an install had more than six profiles.
// Everything here is pure — no canvas, no DOM — so it can be unit-tested.
// ---------------------------------------------------------------------------
const DESK_ROW_SPACING = 4.6 // ZEN fork: was 3.2; wide aisles so agents can walk
const DESK_COL_SPACING = 4.8 // ZEN fork: was 3.6
const WORK_ORIGIN = { x: 0.5, y: 0.5 }
// Floor margin around the desk grid. 3.3 reproduces the original 6.5-deep work
// floor for a two-row grid, so a six-profile install looks exactly as before.
const WORK_PAD = 3.9 // ZEN fork: was 3.3
const LOUNGE_DEPTH = 6.5 // ZEN fork: was 6.0 // lounge zone depth (its furniture is a fixed size)
const ROOMS_GAP = 0.5    // gap before the east wing (six office rooms)
const ROOMS_DEPTH = 3.9  // depth of each east-wing band
const ROOMS_VGAP = 0.15
const ROOM_STEP = ROOMS_DEPTH + ROOMS_VGAP // rooms are stacked along y
const ROOM_W = 8.5       // width of the east wing: a boardroom table and a fitted kitchenette have to fit
const LOUNGE_GAP = 1.3   // gap between the work floor and the lounge floor
const LOUNGE_W = 16.5    // minimum scene width: the lounge ring fits and three exec offices + the hall fit
// ZEN fork: executive band between the work floor and the lounge: three private
// offices (CEO, orchestrator, reviewer) plus an open hall on the east end.
const EXEC_BAND = 4.6    // wall-to-wall depth of the band (inner depth 4.4)
const HALL_W = 2.2       // the open hall that links work <-> lounge <-> rooms
const EXEC_OW_MAX = 5.6  // widest office; anything wider goes to the hall
// The lounge GROUP — ring of stools + coffee table + sofa — is a fixed size. Its
// own bounding box, measured from the anchor sceneLayout hands out, spans
// x [-0.3, +3.8] and y [-0.1, +4.55], so its centre sits at these offsets.
// sceneLayout therefore anchors the group at the ZONE's centre instead of at the
// work floor's left edge: pinning it left crammed the whole group into the first
// third of an 11-wide zone and left the rest of the floor empty.
const LOUNGE_GROUP_CX = 2.05
const LOUNGE_GROUP_CY = 2.225
const MAX_COLS = 5       // widest desk grid
const MIN_SCALE = 10     // smallest scene scale that still fits a huge install
const MAX_SCALE = 64

// ---------------------------------------------------------------------------
// View transform (zoom + pan).
//
// `zoom` is a MULTIPLIER on the fit-to-canvas scale, so 1 = "fit the whole
// office" and the default look is byte-identical to before this feature. The
// transform is a pure function of (canvas size, layout, zoom, pan) precisely so
// the wheel/pan handlers and drawFrame can never disagree about where a desk
// landed — a click is hit-tested against the very transform the pixels came
// from (drawFrame hands it back).
// ---------------------------------------------------------------------------
const VIEW_ZOOM_MIN = 0.4
const VIEW_ZOOM_MAX = 6

function clampZoom(z) {
  if (!Number.isFinite(z)) return 1
  return Math.max(VIEW_ZOOM_MIN, Math.min(VIEW_ZOOM_MAX, z))
}

function frameTransform(cssW, cssH, L, zoom, panX, panY) {
  const margin = 24
  const sceneH = Math.max(120, cssH)
  const scaleFit = Math.min(
    (cssW - margin * 2) / L.projW,
    (sceneH - margin * 2) / L.projH,
  )
  // Clamp the FIT to a sane band (a 40-profile install must not vanish, a tiny
  // one must not fill the screen), then let the user's zoom multiply it freely.
  const base = Math.max(MIN_SCALE, Math.min(MAX_SCALE, scaleFit))
  const z = clampZoom(zoom)
  const scale = base * z
  const leftMost = (0 - L.worldH) * ISO_X * scale
  const topMost = -3.0 * scale
  const px = Number.isFinite(panX) ? panX : 0
  const py = Number.isFinite(panY) ? panY : 0
  const ox = margin - leftMost +
    Math.max(0, (cssW - margin * 2 - L.projW * scale) / 2) + px
  const oy = margin - topMost + py
  return { ox, oy, scale, fit: scaleFit, zoom: z }
}

// Zoom to `nextZoom` while keeping the world point under (ax, ay) pinned to
// that screen position — the standard "zoom at the cursor" feel. Both the
// before and after transforms come from frameTransform, so the anchoring is
// exact rather than approximate.
function zoomAbout(cssW, cssH, L, view, nextZoom, ax, ay) {
  const before = frameTransform(cssW, cssH, L, view.zoom, view.panX, view.panY)
  const nx = clampZoom(nextZoom)
  const base = frameTransform(cssW, cssH, L, nx, 0, 0)
  const k = before.scale === 0 ? 1 : base.scale / before.scale
  const cx = Number.isFinite(ax) ? ax : cssW / 2
  const cy = Number.isFinite(ay) ? ay : cssH / 2
  return {
    zoom: nx,
    panX: cx - (cx - before.ox) * k - base.ox,
    panY: cy - (cy - before.oy) * k - base.oy,
  }
}

// Near-square desk grid for `count` desks: 6 -> 3x2 (unchanged), 9 -> 3x3,
// 12 -> 4x3, 25 -> 5x5.
function deskGrid(count) {
  const n = Math.max(1, Math.floor(count) || 1)
  let cols = Math.max(2, Math.min(MAX_COLS, Math.ceil(Math.sqrt(n))))
  if (cols > n) cols = n
  return { cols, rows: Math.ceil(n / cols) }
}

// World-space extents of the whole scene for `count` desks, plus the isometric
// bounding box used to fit it into the canvas.
function sceneLayout(count) {
  const { cols, rows } = deskGrid(count)
  const workW = (cols - 1) * DESK_COL_SPACING + WORK_PAD
  const workH = (rows - 1) * DESK_ROW_SPACING + WORK_PAD
  const worldW = Math.max(LOUNGE_W, workW)
  const execY = workH + 0.55 // work-side wall of the exec band
  const execOW = Math.min(EXEC_OW_MAX, (worldW - HALL_W) / 3)
  const loungeY0 = workH + LOUNGE_GAP + EXEC_BAND
  const roomsX0 = worldW + ROOMS_GAP
  const roomsY0 = 0
  const loungeDepth = Math.max(LOUNGE_DEPTH, 6 * ROOM_STEP - ROOMS_VGAP - loungeY0)
  const worldH = loungeY0 + loungeDepth
  // Ground plane projects to (w + h) * ISO_X wide and (w + h) * ISO_Y tall;
  // add the z extent above it (monitors + name labels sit at z ≈ 2.1-3.0).
  return {
    cols,
    rows,
    workW,
    workH,
    worldW,
    worldH,
    loungeY0,
    roomsX0,
    roomsY0,
    loungeDepth,
    execY,
    execOW,
    hallX0: 3 * execOW,
    fullW: roomsX0 + ROOM_W,
    projW: (roomsX0 + ROOM_W + worldH) * ISO_X,
    projH: (roomsX0 + ROOM_W + worldH) * ISO_Y + 3.0,
    // Lounge furniture is anchored so the GROUP is centred in the lounge zone
    // (see LOUNGE_GROUP_C*), instead of hanging off the work floor's left edge.
    lounge: {
      x: worldW / 2 - LOUNGE_GROUP_CX,
      y: loungeY0 + loungeDepth / 2 - LOUNGE_GROUP_CY,
    },
  }
}

function deskSlot(index, cols) {
  const col = index % cols
  const row = Math.floor(index / cols)
  return {
    x: WORK_ORIGIN.x + col * DESK_COL_SPACING,
    y: WORK_ORIGIN.y + row * DESK_ROW_SPACING,
  }
}

// ZEN fork: leadership offices. The FIRST entry of each role sits in its own
// office (0 CEO = supervisor, 1 orchestrator, 2 reviewer); every other entry
// packs the open desk grid in order, so the grid never has holes.
const EXEC_ROLES = ['supervisor', 'orchestrator', 'reviewer']
const EXEC_TITLES = ['CEO', 'ORCHESTRATOR', 'REVIEWER']
const EXEC_TINTS = ['#e0b44c', '#6f9bff', '#4fcf8f']
function stationMap(entries) {
  const list = Array.isArray(entries) ? entries : []
  const execOf = [-1, -1, -1]
  let desks = 0
  const st = list.map((e, i) => {
    const k = e && e.kind === 'agent' ? EXEC_ROLES.indexOf(e.slot) : -1
    if (k >= 0 && execOf[k] < 0) { execOf[k] = i; return { exec: k } }
    return { desk: desks++ }
  })
  st.desks = desks
  st.execOf = execOf
  return st
}
function execSlot(k, L) { return { x: k * L.execOW + 0.55, y: L.execY + 0.75 } }
function execDoorX(k, L) { return (k + 1) * L.execOW - 1.4 }
// Desk slot of entry i: its office desk, or its packed grid desk.
function stationSlot(i, L) {
  const s = L && L.st ? L.st[i] : null
  if (s && s.exec != null) return execSlot(s.exec, L)
  return deskSlot(s ? s.desk : i, L.cols)
}

function loungeSlot(index, total, lounge) {
  const t = total > 0 ? total : 1
  const angle = (index / t) * Math.PI * 2
  // Up to 3 sit on the original ring; more spread sideways (an ellipse) so
  // name pills do not stack on top of each other.
  const rx = 1.7 + Math.min(2.0, Math.max(0, t - 3) * 0.35)
  return {
    x: lounge.x + 2.0 + Math.cos(angle) * rx,
    y: lounge.y + 1.6 + Math.sin(angle) * 1.65,
  }
}

// ---------------------------------------------------------------------------
// Hit testing.
//
// A desk is clickable, so the click handler needs the inverse of the frame
// projection. drawFrame hands back the transform it drew with (ox/oy/scale +
// the layout), and these helpers turn a CSS-pixel point back into a desk index.
// Pure functions — no canvas, no DOM — so they are unit-testable.
// ---------------------------------------------------------------------------
const DESK_W = 2.2        // desk footprint (x)
const DESK_D = 1.1        // desk footprint (y)
const DESK_H = 1.6        // desk + monitor + name label, for the click target

// Screen-space (CSS px) bounding box of one desk's clickable volume.
function deskHitBox(slot, ox, oy, scale) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
  for (const dx of [0, DESK_W]) {
    for (const dy of [0, DESK_D]) {
      for (const dz of [0, DESK_H]) {
        const [px, py] = iso(slot.x + dx, slot.y + dy, dz, scale)
        const sx = ox + px
        const sy = oy + py
        if (sx < x0) x0 = sx
        if (sx > x1) x1 = sx
        if (sy < y0) y0 = sy
        if (sy > y1) y1 = sy
      }
    }
  }
  return { x0, y0, x1, y1 }
}

// Which desk is under (px, py) in CSS px? Boxes overlap in an isometric scene,
// so among the hits pick the FRONT-most one (largest slot.x + slot.y, the order
// drawFrame paints in), which is the desk the user actually sees on top.
function hitTestDesks(entries, frame, px, py) {
  if (!frame || !Array.isArray(entries)) return -1
  const { ox, oy, scale, layout } = frame
  let bestIndex = -1
  let bestDepth = -Infinity
  for (let i = 0; i < entries.length; i++) {
    const slot = stationSlot(i, layout)
    const box = deskHitBox(slot, ox, oy, scale)
    if (px < box.x0 || px > box.x1 || py < box.y0 || py > box.y1) continue
    const depth = slot.x + slot.y
    if (depth > bestDepth) {
      bestDepth = depth
      bestIndex = i
    }
  }
  return bestIndex
}

// ---------------------------------------------------------------------------
// Palette that FOLLOWS the Hermes global theme. buildPalette reads the app's
// --ui-bg each frame and picks a light or dark scene palette from its
// luminance, so toggling Hermes's theme flips the office automatically.
// getComputedStyle also supplies the accent color.
// ---------------------------------------------------------------------------
function buildPalette(canvas) {
  const cs = getComputedStyle(canvas)
  const accentDark = (cs.getPropertyValue('--ui-accent') || '#4c9aff').trim() || '#4c9aff'
  const accentLight = (cs.getPropertyValue('--ui-accent') || '#2563eb').trim() || '#2563eb'
  // FOLLOW THE HOST THEME via the definitive signal: Hermes toggles a `.dark`
  // class on document.documentElement (:root.dark in styles.css, Tailwind
  // darkMode:class). No color parsing / luminance guessing needed.
  let isDark = true
  try {
    isDark = document.documentElement.classList.contains('dark')
  } catch (e) {
    isDark = true
  }
  const isLight = !isDark
  if (isLight) {
    return {
      mode: 'light',
      bg: '#f4f5f7',
      stroke: '#c9ced6',
      textSec: '#3a3f45',
      textTer: '#6b7280',
      textQuat: '#9aa1ab',
      accent: accentLight,
      // Floor overlays: dark-tinted rgba on light bg so zones read.
      floorWorkFill: 'rgba(20, 24, 32, 0.05)',
      floorLoungeFill: 'rgba(20, 24, 32, 0.09)',
      // Furniture (lighter greys for chair + monitor body on light bg).
      chairTop: '#c3c8d0',
      chairBackTop: '#cfd4dc',
      chairPost: '#9aa1ab',
      chairBase: '#aeb4be',
      monitorShell: '#c6cbd3',
      keyboard: '#b6bcc6',
      deskWood: '#c9a876',
      screenOff: '#dfe3e8',
      screenOffGlow: '#e8ecf1',
      // Screen ON base/glow — cool but LIGHT-tinted so the terminal-green
      // content still reads and the monitor doesn't look muddy on the light bg.
      screenOnBase: '#b7ccd4',
      screenOnGlow: '#cfe0e6',
      stool: '#b0b6c0',
      // Screen-on green (slightly darker on light bg for contrast).
      screenGreenBusy: '#1f9d57',
      screenGreenIdle: '#178a49',
      // Name pill: light with subtle border and dark text.
      pillColor: 'rgba(255, 255, 255, 0.85)',
      pillBorder: 'rgba(0, 0, 0, 0.15)',
      offlineNameColor: '#9aa1ab',
      // Figure tones (skin/hair/trousers are neutral so the profile-colored
      // clothes still carry identity; only the person is ever profile-hued).
      skin: '#f2c69d',
      skinShadow: '#cf9a63',
      hair: '#3b2c22',
      hairLit: '#5b4433',
      trouser: '#7d879a',
      shoe: '#40464f',
      shadowInk: '#232a36',
    }
  }
  // DARK (default; keeps existing look).
  const cs2 = cs
  return {
    mode: 'dark',
    bg: ((cs2.getPropertyValue('--ui-bg') || '#0b0d10').trim() || '#0b0d10'),
    stroke: '#2a2f36',
    textSec: '#c8ccd1',
    textTer: '#8b9098',
    textQuat: '#5b6169',
    accent: accentDark,
    floorWorkFill: rgba(accentDark, 0.04),
    floorLoungeFill: rgba(accentDark, 0.07),
    chairTop: '#3a3f45',
    chairBackTop: '#43484e',
    chairPost: '#22262b',
    chairBase: '#2a2f36',
    monitorShell: '#2f353d',
    keyboard: '#3c434c',
    deskWood: '#9c7a52',
    screenOff: '#151719',
    screenOffGlow: '#1c1f22',
    screenOnBase: '#263d47',
    screenOnGlow: '#2f4a55',
    stool: '#2c3035',
    screenGreenBusy: '#39ff88',
    screenGreenIdle: '#2fbf6a',
    pillColor: 'rgba(8, 10, 14, 0.9)',
    pillBorder: null,
    offlineNameColor: '#5a5f66',
    // Figure tones — see the light-mode note above.
    skin: '#e9b98f',
    skinShadow: '#a9713f',
    hair: '#241d1a',
    hairLit: '#3f342a',
    trouser: '#39414e',
    shoe: '#22262c',
    shadowInk: '#000000',
  }
}

// Accent outline on the floor under the SELECTED desk, so a click has visible
// feedback. Drawn before the desks so it reads as a mat, not a box.
function drawSelection(c, ox, oy, scale, slot, accent) {
  const pad = 0.28
  const corners = [
    [slot.x - pad, slot.y - pad],
    [slot.x + DESK_W + pad, slot.y - pad],
    [slot.x + DESK_W + pad, slot.y + DESK_D + pad],
    [slot.x - pad, slot.y + DESK_D + pad],
  ]
  c.save()
  c.beginPath()
  corners.forEach(([x, y], i) => {
    const [px, py] = iso(x, y, 0.02, scale)
    if (i === 0) c.moveTo(ox + px, oy + py)
    else c.lineTo(ox + px, oy + py)
  })
  c.closePath()
  // Never parse the accent (it can be an oklch()/color-mix() expression the
  // canvas will not accept) — modulate alpha on the color itself.
  c.globalAlpha = 0.16
  c.fillStyle = accent
  c.fill()
  c.globalAlpha = 0.9
  c.strokeStyle = accent
  c.lineWidth = 2.5
  c.stroke()
  c.restore()
}

// ---------------------------------------------------------------------------
// Frame draw.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// ZEN fork: office decor. Walls, windows, task board, status display, shelves,
// server rack, plants, water cooler, coffee bar, rug and lamp. Pure canvas, same
// iso helpers as the desks, no new dependencies, no per-frame allocation beyond
// short arrays.
// ---------------------------------------------------------------------------
const WALL_Y = -0.9
const WALL_D = 0.3
const WALL_H = 2.6

function planeFn(axis, c0, a0, a1, z0, z1) {
  return axis === 'n'
    ? (u, v) => [a0 + (a1 - a0) * u, c0, z0 + (z1 - z0) * v]
    : (u, v) => [c0, a0 + (a1 - a0) * u, z0 + (z1 - z0) * v]
}

function planeQuad(c, ox, oy, scale, f, u0, v0, u1, v1, fill, stroke) {
  c.beginPath()
  const corners = [[u0, v0], [u1, v0], [u1, v1], [u0, v1]]
  for (let i = 0; i < 4; i++) {
    const w = f(corners[i][0], corners[i][1])
    const [x, y] = iso(w[0], w[1], w[2], scale)
    if (i === 0) c.moveTo(ox + x, oy + y)
    else c.lineTo(ox + x, oy + y)
  }
  c.closePath()
  if (fill) { c.fillStyle = fill; c.fill() }
  if (stroke) { c.strokeStyle = stroke; c.lineWidth = 1; c.stroke() }
}

// Flat text on the north wall plane (reads along +x). Not for the west wall:
// that plane is mirrored on screen.
function planeText(c, ox, oy, scale, x, y, z, text, size, color, align) {
  const [sx, sy] = iso(x, y, z, scale)
  const k = 100
  c.save()
  c.transform(ISO_X * scale / k, ISO_Y * scale / k, 0, scale / k, ox + sx, oy + sy)
  c.font = '600 ' + Math.round(size * k) + 'px system-ui, "Segoe UI", sans-serif'
  c.fillStyle = color
  c.textAlign = align || 'left'
  c.textBaseline = 'alphabetic'
  c.fillText(text, 0, 0)
  c.restore()
}

function drawPlant(c, ox, oy, scale, x, y, P, tall) {
  softShadow(c, ox, oy, x, y, 0.5, scale, P.shadowInk, 0.2)
  drawCylinder(c, ox, oy, x, y, 0, 0.34, 0.2, scale, '#7a4b36')
  drawIsoDiscSoft(c, ox, oy, x, y, 0.35, 0.17, scale, '#3b2a20')
  const lift = tall ? 0.45 : 0
  const blobs = [[0, 0, 0.75, 0.30], [0.14, 0.05, 0.95, 0.24], [-0.14, -0.04, 1.0, 0.24],
    [0.05, -0.1, 1.2 + lift, 0.2], [-0.05, 0.1, 1.35 + lift, 0.17]]
  for (const [dx, dy, z, r] of blobs) {
    const [bx, by] = screenPt(ox, oy, x + dx, y + dy, z, scale)
    fillEllipse(c, bx, by, r * scale, r * scale * 0.92, z > 1 ? '#3f9e5a' : '#2f7d48')
  }
}

function drawBookshelf(c, ox, oy, scale, x, y, w, P) {
  const wood = P.mode === 'light' ? '#a98458' : '#5a3f27'
  drawIsoBoxSoft(c, ox, oy, x, y, 0, w, 0.45, 1.6, scale, wood, { top: 0.18 })
  const inkBase = ['#c0564b', '#4b86c0', '#d6a84a', '#5aa06a', '#8a6cc0', '#c0c0c8']
  for (let r = 0; r < 3; r++) {
    const z = 0.12 + r * 0.5
    const n = Math.floor((w - 0.2) / 0.17)
    for (let i = 0; i < n; i++) {
      const h = 0.28 + ((i * 7 + r * 3) % 5) * 0.035
      drawIsoBoxSoft(c, ox, oy, x + 0.1 + i * 0.17, y + 0.22, z, 0.13, 0.2, h, scale,
        inkBase[(i + r * 2) % inkBase.length], { top: 0.1 })
    }
  }
}

function drawServerRack(c, ox, oy, scale, x, y, tSec, busyCount, P) {
  drawIsoBoxSoft(c, ox, oy, x, y, 0, 0.7, 0.9, 1.9, scale, '#262c38', { top: 0.12 })
  const rate = busyCount > 0 ? 4 + busyCount * 2.5 : 1.6
  for (let r = 0; r < 7; r++) {
    for (let k = 0; k < 3; k++) {
      const on = Math.sin(tSec * rate + r * 1.9 + k * 2.7) > (busyCount > 0 ? -0.2 : 0.35)
      const [lx, ly] = screenPt(ox, oy, x + 0.7, y + 0.15 + k * 0.12, 0.25 + r * 0.24, scale)
      fillEllipse(c, lx, ly, scale * 0.035, scale * 0.035,
        on ? (k === 0 ? '#52e08a' : k === 1 ? '#5aa8ff' : '#ffb347') : '#3a4252')
    }
    const [sx0, sy0] = screenPt(ox, oy, x + 0.7, y + 0.55, 0.25 + r * 0.24, scale)
    const [sx1, sy1] = screenPt(ox, oy, x + 0.7, y + 0.8, 0.25 + r * 0.24, scale)
    c.strokeStyle = '#3a4252'
    c.lineWidth = Math.max(1, scale * 0.02)
    c.beginPath(); c.moveTo(sx0, sy0); c.lineTo(sx1, sy1); c.stroke()
  }
}

function drawWaterCooler(c, ox, oy, scale, x, y, P) {
  softShadow(c, ox, oy, x, y, 0.5, scale, P.shadowInk, 0.2)
  drawIsoBoxSoft(c, ox, oy, x - 0.25, y - 0.25, 0, 0.5, 0.5, 0.85, scale, '#cfd6e0', { top: 0.15 })
  drawCylinder(c, ox, oy, x, y, 0.85, 1.55, 0.2, scale, 'rgba(110,190,255,0.85)')
  drawIsoDiscSoft(c, ox, oy, x, y, 1.56, 0.2, scale, '#9fd3ff')
}

function drawCoffeeBar(c, ox, oy, scale, x, y, tSec, P) {
  const wood = P.mode === 'light' ? '#c9a876' : '#6b4b2a'
  drawIsoBoxSoft(c, ox, oy, x, y, 0, 1.7, 0.6, 0.95, scale, wood, { top: 0.18 })
  drawIsoBoxSoft(c, ox, oy, x + 0.2, y + 0.12, 0.95, 0.5, 0.36, 0.42, scale, '#2b303a', { top: 0.14 })
  const [lx, ly] = screenPt(ox, oy, x + 0.45, y + 0.48, 1.2, scale)
  fillEllipse(c, lx, ly, scale * 0.035, scale * 0.035, Math.sin(tSec * 2) > -0.3 ? '#ff5f5f' : '#7a3a3a')
  for (let i = 0; i < 2; i++) {
    drawCylinder(c, ox, oy, x + 0.95 + i * 0.28, y + 0.3, 0.95, 1.07, 0.07, scale, '#f2ede4')
  }
}

function drawFloorLamp(c, ox, oy, scale, x, y, tSec, P, glow) {
  const gk = glow == null ? 1 : glow
  softShadow(c, ox, oy, x, y, 0.4, scale, P.shadowInk, 0.2)
  drawCylinder(c, ox, oy, x, y, 0, 0.05, 0.2, scale, '#2b303a')
  drawCylinder(c, ox, oy, x, y, 0.05, 1.6, 0.03, scale, '#2b303a')
  const [gx, gy] = screenPt(ox, oy, x, y, 1.7, scale)
  const gr = scale * 1.6
  const grad = c.createRadialGradient(gx, gy, 2, gx, gy, gr)
  grad.addColorStop(0, 'rgba(255,214,140,' + 0.30 * gk + ')')
  grad.addColorStop(1, 'rgba(255,214,140,0)')
  c.save()
  c.globalCompositeOperation = 'lighter'
  fillEllipse(c, gx, gy, gr, gr * 0.9, grad)
  c.restore()
  drawCylinder(c, ox, oy, x, y, 1.5, 1.8, 0.17, scale, '#ffd68c')
}

// stats: { working, done, workColors[], doneColors[], tokens, count }
function drawDecorBack(c, ox, oy, scale, L, P, tSec, stats) {
  const dark = P.mode !== 'light'
  const wall = dark ? '#161c2a' : '#d5dae3'
  const trim = dark ? '#222b3d' : '#c2c8d3'
  const ink = dark ? '#dfe7f5' : '#1f2937'
  const sub = dark ? '#8fa0bb' : '#5b6575'
  // Floor strip behind the desks, so shelves and plants stand on something.
  drawFloor(c, ox, oy, 0, WALL_Y + WALL_D, L.worldW, -(WALL_Y + WALL_D), scale,
    { fill: P.floorWorkFill, stroke: P.stroke })
  drawFloor(c, ox, oy, L.worldW, WALL_Y + WALL_D, L.fullW - L.worldW, -(WALL_Y + WALL_D), scale,
    { fill: P.floorLoungeFill, stroke: P.stroke })
  // Walls: west first, then north, so the corner overlaps correctly.
  drawIsoBoxSoft(c, ox, oy, -WALL_D, WALL_Y, 0, WALL_D, L.worldH - WALL_Y, WALL_H, scale, wall, { top: 0.1 })
  drawIsoBoxSoft(c, ox, oy, -WALL_D, WALL_Y, 0, L.fullW + WALL_D, WALL_D, WALL_H, scale, wall, { top: 0.1 })
  const wy = WALL_Y + WALL_D // north wall front face
  const north = (a0, a1, z0, z1) => planeFn('n', wy, a0, a1, z0, z1)
  // Skirting.
  planeQuad(c, ox, oy, scale, north(0, L.worldW, 0, 0.14), 0, 0, 1, 1, trim)

  // Windows (repeat to fill the wall) with a soft sky gradient.
  const [skyTop, skyBot, night] = fxSky(fxHour())
  const winXs = [3.3]
  for (let wx = 11.4; wx + 1.8 < L.worldW - 0.3; wx += 2.4) winXs.push(wx)
  for (const wx of winXs) {
    const f = north(wx, wx + 1.8, 0.9, 2.3)
    planeQuad(c, ox, oy, scale, f, 0, 0, 1, 0.5, skyBot, trim)
    planeQuad(c, ox, oy, scale, f, 0, 0.5, 1, 1, skyTop)
    if (night > 0.3) {
      c.save(); c.globalAlpha = night
      for (let k = 0; k < 6; k++) {
        const su = 0.1 + ((k * 0.37 + wx * 0.13) % 0.8), sv = 0.55 + ((k * 0.23) % 0.38)
        const tw = 0.4 + 0.6 * Math.abs(Math.sin(tSec * 1.3 + k * 2 + wx))
        planeQuad(c, ox, oy, scale, f, su, sv, su + 0.03, sv + 0.05, 'rgba(255,255,255,' + tw + ')')
      }
      c.restore()
    }
    planeQuad(c, ox, oy, scale, f, 0.495, 0, 0.505, 1, trim)
    planeQuad(c, ox, oy, scale, f, 0, 0.495, 1, 0.505, trim)
  }
  // West wall window.
  planeQuad(c, ox, oy, scale, planeFn('w', 0, 0.5, 1.7, 0.9, 2.3), 0, 0, 1, 1, skyBot, trim)

  // Task board: columns follow the live agents (colour = model).
  {
    const bx0 = 5.3, bx1 = 8.1
    const f = north(bx0, bx1, 0.9, 2.3)
    planeQuad(c, ox, oy, scale, f, 0, 0, 1, 1, dark ? '#e9edf5' : '#fbfcfe', trim)
    planeText(c, ox, oy, scale, bx0 + 0.1, wy, 2.12, 'TASK BOARD', 0.15, '#2b3446')
    const cols = [['WORKING', stats.workColors], ['DONE', stats.doneColors]]
    cols.forEach(([label, colors], ci) => {
      const cx0 = bx0 + 0.12 + ci * 1.34
      planeText(c, ox, oy, scale, cx0, wy, 1.92, label, 0.11, '#6b7485')
      const shown = colors.slice(0, 4)
      shown.forEach((note, i) => {
        const nf = north(cx0, cx0 + 0.55, 1.62 - Math.floor(i / 2) * 0.34, 1.9 - Math.floor(i / 2) * 0.34)
        const u0 = (i % 2) * 0.55
        const sc = Math.max(0.05, Math.min(1, note.age / 0.7))
        const bounce = sc < 1 ? 1 + 0.25 * Math.sin(sc * Math.PI) : 1
        const hw = 0.23 * sc * bounce, hh = 0.5 * sc * bounce
        planeQuad(c, ox, oy, scale, nf, u0 + 0.23 - hw, 0.5 - hh, u0 + 0.23 + hw, 0.5 + hh, note.col)
      })
      if (colors.length > 4) planeText(c, ox, oy, scale, cx0, wy, 1.0, '+' + (colors.length - 4), 0.14, '#6b7485')
    })
  }

  // Status display.
  {
    const dx0 = 8.4, dx1 = 11.0
    const f = north(dx0, dx1, 1.1, 2.3)
    planeQuad(c, ox, oy, scale, f, 0, 0, 1, 1, '#0b0f17', dark ? '#3a4660' : '#9aa5b8')
    planeText(c, ox, oy, scale, dx0 + 0.15, wy, 2.05, 'ZEN AGENT TEAM', 0.15, '#7fd6ff')
    const live = stats.working > 0
    planeText(c, ox, oy, scale, dx0 + 0.15, wy, 1.78,
      stats.working + ' working · ' + stats.done + ' idle', 0.14, live ? '#7dffb0' : '#aab4c3')
    planeText(c, ox, oy, scale, dx0 + 0.15, wy, 1.5,
      formatCompact(stats.tokens) + ' tokens', 0.12, '#aab4c3')
    const blink = live && Math.sin(tSec * 4) > 0
    planeText(c, ox, oy, scale, dx1 - 0.15, wy, 2.05, blink || !live ? '●' : '○', 0.14,
      live ? '#52e08a' : '#566176', 'right')
  }

  planeText(c, ox, oy, scale, 0.45, wy, 1.92, 'WORKSPACE', 0.3, sub)
  drawBookshelf(c, ox, oy, scale, 0.4, WALL_Y + WALL_D + 0.05, 2.0, P)
  drawServerRack(c, ox, oy, scale, 0.03, 2.9, tSec, stats.working > 0 ? 1 + stats.rate * 3 : 0, P)
  // Props in the strip behind the desks (y < 0): all of them sit behind every
  // desk, so they belong in this back pass.
  drawWaterCooler(c, ox, oy, scale, 2.9, -0.35, P)
  drawPlant(c, ox, oy, scale, 4.7, -0.3, P, true)
  drawPlant(c, ox, oy, scale, L.worldW - 0.5, -0.3, P, false)
}

function drawLoungeDecor(c, ox, oy, scale, lounge, P, tSec, accent, lampGlow) {
  // Round rug under the stool ring.
  drawIsoDiscSoft(c, ox, oy, lounge.x + 2.0, lounge.y + 1.9, 0.01, 3.1, scale,
    P.mode === 'light' ? '#c9d2e3' : shade(accent, -0.62), { top: 0.0 })
  drawFloorLamp(c, ox, oy, scale, lounge.x + 5.0, lounge.y + 3.9, tSec, P, lampGlow)
  drawPlant(c, ox, oy, scale, lounge.x - 0.9, lounge.y + 4.3, P, true)
  drawPlant(c, ox, oy, scale, lounge.x + 5.2, lounge.y + 0.4, P, false)
}


// ---------------------------------------------------------------------------
// ZEN fork: agent movement. Pure state (per entry id) + a router over the
// office aisles. Agents walk desk <-> lounge when their state changes, stop at
// the task board when they finish, and idle ones wander to the coffee bar, the
// water cooler or the board now and then. First sight of an agent places it
// straight on its seat (no walk on page load).
// ---------------------------------------------------------------------------
const MOVERS = new Map()
const WALK_SPEED = 2.4
const aisleXAt = (slotX) => slotX + DESK_COL_SPACING / 2 + 1.1

function nearestAisleX(x, L) {
  let best = aisleXAt(WORK_ORIGIN.x), bd = Infinity
  for (let k = 0; k < L.cols; k++) {
    const ax = aisleXAt(WORK_ORIGIN.x + k * DESK_COL_SPACING)
    const d = Math.abs(ax - x)
    if (d < bd) { bd = d; best = ax }
  }
  return best
}

function deskLoc(i, L) {
  const slot = stationSlot(i, L)
  const S = deskLayout(slot)
  const s = L.st ? L.st[i] : null
  if (s && s.exec != null) return { zone: 'exec', k: s.exec, x: S.cx, y: S.cy }
  return { zone: 'work', x: S.cx, y: S.cy, ax: aisleXAt(slot.x) }
}
// Zone of a free point (a walker re-routed mid-walk, a sleeper leaving a bed).
function zoneAt(x, y, L) {
  if (x > L.worldW + 0.15) return { zone: 'rooms', x, y }
  if (y < L.execY) return { zone: 'work', x, y, ax: nearestAisleX(x, L) }
  if (y < L.loungeY0 - 0.55) {
    return x >= L.hallX0 ? { zone: 'hall', x, y } : { zone: 'exec', k: Math.min(2, Math.floor(x / L.execOW)), x, y }
  }
  return { zone: 'lounge', x, y }
}
function loungeLoc(idx, total, L) {
  const sl = loungeSlot(idx, total, L.lounge)
  return { zone: 'lounge', x: sl.x, y: sl.y }
}
function poiLocs(L) {
  const bx = nearestAisleX(6.7, L), cx = nearestAisleX(3.4, L)
  return {
    board: { zone: 'work', x: 6.7, y: -0.15, ax: bx },
    cooler: { zone: 'work', x: 3.4, y: -0.1, ax: cx },
    coffee: { zone: 'rooms', x: roomsLayout(L).coffee.x, y: roomsLayout(L).coffee.y },
  }
}

const ROOM_DOOR_Y = [0, 1, 2, 3, 4, 5].map((k) => k * ROOM_STEP + 1.35)
function doorX1(L) { return (L.hallX0 + L.worldW) / 2 } // centre of the hall between work and lounge
function roomIdxAt(y) { return Math.min(WING_N - 1, Math.max(0, Math.floor(y / ROOM_STEP))) }
function roomDoor(r, L) {
  const R = roomsLayout(L), y = ROOM_DOOR_Y[r]
  return {
    inner: { x: R.x0 + 0.9, y },
    outer: { zone: y < L.workH ? 'work' : y < L.loungeY0 ? 'hall' : 'lounge', x: L.worldW - 0.3, y, ax: nearestAisleX(L.worldW - 0.3, L) },
  }
}
// Every walking route passes through a door: work <-> lounge, and each room's west door.
function routePts(a, b, L) {
  if (a.zone === 'rooms' || b.zone === 'rooms') {
    const R = roomsLayout(L)
    if (a.zone === 'rooms' && b.zone === 'rooms') {
      const ra = roomIdxAt(a.y), rb = roomIdxAt(b.y)
      if (ra === rb) return [{ x: b.x, y: b.y }]
      if (Math.abs(ra - rb) > 1) {
        const mid = { zone: 'rooms', x: R.x0 + 2.0, y: ROOM_DOOR_Y[roomIdxAt(b.y)] }
        return routePts(a, mid, L).concat(routePts(mid, b, L))
      }
      const sg = rb > ra ? 1 : -1, wy = Math.max(ra, rb) * ROOM_STEP - 0.15
      return [{ x: R.x0 + 2.5, y: wy - sg * 0.8 }, { x: R.x0 + 2.5, y: wy + sg * 0.8 }, { x: b.x, y: b.y }]
    }
    if (b.zone === 'rooms') {
      const d = roomDoor(roomIdxAt(b.y), L)
      return routePts(a, d.outer, L).concat([{ x: d.inner.x, y: d.inner.y }, { x: b.x, y: b.y }])
    }
    const d = roomDoor(roomIdxAt(a.y), L)
    return [{ x: d.inner.x, y: d.inner.y }, { x: d.outer.x, y: d.outer.y }].concat(routePts(d.outer, b, L))
  }
  const yb = L.workH - 0.6, yl = L.loungeY0 + 0.6, dx = doorX1(L)
  // Exec offices: seat -> own door on the work side -> the work aisle line.
  if (a.zone === 'exec' || b.zone === 'exec') {
    if (a.zone === 'exec' && b.zone === 'exec' && a.k === b.k) return [{ x: b.x, y: b.y }]
    if (a.zone === 'exec') {
      const dX = execDoorX(a.k, L)
      return [{ x: dX, y: a.y + 0.55 }].concat(routePts({ zone: 'work', x: dX, y: yb, ax: dX }, b, L))
    }
    const dX = execDoorX(b.k, L)
    return routePts(a, { zone: 'work', x: dX, y: yb, ax: dX }, L).concat([{ x: dX, y: b.y + 0.55 }, { x: b.x, y: b.y }])
  }
  // The hall (east end of the exec band): walk its centre line.
  if (a.zone === 'hall' || b.zone === 'hall') {
    if (a.zone === 'hall' && b.zone === 'hall') return [{ x: dx, y: a.y }, { x: dx, y: b.y }, { x: b.x, y: b.y }]
    if (a.zone === 'hall') {
      return b.zone === 'lounge'
        ? [{ x: dx, y: a.y }, { x: dx, y: yl }, { x: b.x, y: yl }, { x: b.x, y: b.y }]
        : [{ x: dx, y: a.y }].concat(routePts({ zone: 'work', x: dx, y: yb, ax: dx }, b, L))
    }
    return a.zone === 'lounge'
      ? [{ x: a.x, y: yl }, { x: dx, y: yl }, { x: dx, y: b.y }, { x: b.x, y: b.y }]
      : routePts(a, { zone: 'work', x: dx, y: yb, ax: dx }, L).concat([{ x: dx, y: b.y }, { x: b.x, y: b.y }])
  }
  if (a.zone === b.zone && a.zone !== 'work') return [{ x: b.x, y: b.y }]
  const out = []
  if (a.zone === 'work') out.push({ x: a.ax, y: a.y }, { x: a.ax, y: yb })
  else out.push({ x: a.x, y: yl })
  if (a.zone !== b.zone) {
    out.push({ x: dx, y: a.zone === 'work' ? yb : yl }, { x: dx, y: a.zone === 'work' ? yl : yb })
  }
  if (b.zone === 'work') out.push({ x: b.ax, y: yb }, { x: b.ax, y: b.y })
  else out.push({ x: b.x, y: yl })
  out.push({ x: b.x, y: b.y })
  return out
}

function updateMovers(entries, L, assign, tSec) {
  const out = new Map()
  const pois = poiLocs(L)
  const seatOf = (id) => {
    const a = assign.map.get(id)
    if (!a) return loungeLoc(0, 1, L)
    return a.room === 'ring' ? loungeLoc(a.ringIdx, assign.ringTotal, L) : { zone: 'rooms', x: a.x, y: a.y }
  }
  const seen = new Set()
  entries.forEach((entry, i) => {
    const id = entry.profile
    // Executives idle in their own office (seated at the office desk), never in the lounge.
    const exec = !!(L.st && L.st[i] && L.st[i].exec != null)
    const want = entry.busy ? 'desk' : (entry.online ? (exec ? 'office' : 'lounge') : 'none')
    if (want === 'none') { MOVERS.delete(id); return }
    seen.add(id)
    const seat = want === 'lounge' ? seatOf(id) : deskLoc(i, L)
    let m = MOVERS.get(id)
    if (!m) {
      m = { goal: want, x: seat.x, y: seat.y, route: [], pauseUntil: 0, last: tSec,
        wanderAt: tSec + 12 + Math.random() * 30, face: [0, 1] }
      MOVERS.set(id, m)
    }
    const dt = Math.max(0, Math.min(0.1, tSec - m.last))
    m.last = tSec
    const walking = () => m.route.length > 0

    if (want !== m.goal) {
      const here = walking() || m.goal === 'lounge' ? zoneAt(m.x, m.y, L) : deskLoc(i, L)
      const leavingDesk = m.goal === 'desk' && want === 'lounge' && !walking()
      m.route = leavingDesk
        ? [{ x: here.x, y: here.y, pause: 0.9, hop: true }].concat(
          routePts(here, pois.board, L), [{ x: pois.board.x, y: pois.board.y, pause: 3 }], routePts(pois.board, seat, L))
        : routePts(here, seat, L)
      m.goal = want
    } else if (!walking() && (want === 'lounge' || (want === 'office' && !(entry.__fx && entry.__fx.sleep))) &&
      tSec > m.wanderAt && (assign.map.get(id) || {}).room !== 'bed') {
      const visitor = entry.slot === 'reviewer' || entry.slot === 'supervisor' || entry.slot === 'orchestrator'
      const working = []
      entries.forEach((e2, j) => { if (e2.kind === 'agent' && e2.busy && e2.profile !== id) working.push(j) })
      if (visitor && working.length && Math.random() < 0.8) {
        // Review walk / supervisor round: stand beside a working agent, then give a verdict.
        const dl = deskLoc(working[Math.floor(Math.random() * working.length)], L)
        const stand = Object.assign({}, dl, { x: dl.x + 1.0, y: dl.y + 0.25 })
        const verdict = entry.slot === 'reviewer' && Math.random() < 0.3 ? 'bang' : 'thumb'
        m.route = routePts(seat, stand, L).concat(
          [{ x: stand.x, y: stand.y, pause: 4.5, face: [-0.7, -0.7], emote: verdict }], routePts(stand, seat, L))
        m.wanderAt = tSec + 25 + Math.random() * 25
      } else {
        const names = ['coffee', 'cooler', 'board']
        const pick = names[Math.floor(Math.random() * names.length)]
        const poi = pois[pick]
        const pause = 4 + Math.random() * 3
        let chat = null
        if (pick === 'coffee') {
          // Coffee chat: a second idle agent joins.
          const other = entries.find((e2, j) => e2.kind === 'agent' && e2.profile !== id && !e2.busy && e2.online &&
            MOVERS.get(e2.profile) && !MOVERS.get(e2.profile).route.length && Math.random() < 0.6 &&
            !(L.st && L.st[j] && L.st[j].exec != null))
          if (other) {
            const om = MOVERS.get(other.profile)
            const oseat = seatOf(other.profile)
            const spot2 = { zone: poi.zone, x: poi.x + 0.9, y: poi.y }
            om.route = routePts(oseat, spot2, L).concat([{ x: spot2.x, y: spot2.y, pause, face: [-1, 0], emote: 'chat' }], routePts(spot2, oseat, L))
            om.wanderAt = tSec + 40 + Math.random() * 50
            chat = 'chat'
          }
        }
        m.route = routePts(seat, poi, L).concat([{ x: poi.x, y: poi.y, pause, face: pick === 'coffee' ? [0, -1] : [1, 0], emote: chat }], routePts(poi, seat, L))
        m.wanderAt = tSec + 40 + Math.random() * 50
      }
    }

    if (tSec >= m.pauseUntil && walking()) {
      const t = m.route[0]
      const dx = t.x - m.x, dy = t.y - m.y
      const dist = Math.hypot(dx, dy)
      const step = WALK_SPEED * dt
      if (dist > 1e-6) m.face = [dx / dist, dy / dist]
      if (dist <= step) {
        m.x = t.x; m.y = t.y
        m.route.shift()
        if (t.pause) m.pauseUntil = tSec + t.pause
        if (t.face) m.face = t.face
        if (t.emote) m.emote = { kind: t.emote, until: tSec + t.pause }
        if (t.hop) m.hopUntil = tSec + t.pause
      } else {
        m.x += (dx / dist) * step
        m.y += (dy / dist) * step
      }
    }
    const away = walking() || tSec < m.pauseUntil
    if (!away) { m.x = seat.x; m.y = seat.y }
    out.set(id, { x: m.x, y: m.y, face: m.face, away, stand: tSec < m.pauseUntil || !walking(),
      emote: m.emote, hopT: tSec < (m.hopUntil || 0) ? 1 - (m.hopUntil - tSec) / 0.9 : null })
  })
  for (const id of Array.from(MOVERS.keys())) if (!seen.has(id)) MOVERS.delete(id)
  return out
}

// A standing/walking figure built from the same primitives as the seated ones.
// ---------------------------------------------------------------------------
// ZEN fork: logo mascots. Every LLM agent is a small voxel character built from
// its model family's logo (Claude's pixel mascot, DeepSeek's whale, ...).
// Local frame: u = forward, v = lateral (+v is always screen-right), z = up.
// Parts are boxes ('b'), cylinders ('c') and screen-space billboards ('p'),
// sorted back to front; decals are painted on the front, back or side face.
// Stylised approximations of each family's mark, not official artwork.
// ---------------------------------------------------------------------------
const MASCOTS_ON = true
function mascotKind(model) {
  const m = String(model || '').toLowerCase()
  if (m.includes('claude')) return m.includes('opus') ? 'opus' : 'sonnet'
  if (m.includes('deepseek')) return 'deepseek'
  if (m.includes('kimi') || m.includes('moonshot')) return 'kimi'
  if (m.includes('glm') || m.includes('z-ai')) return 'glm'
  if (m.includes('nemotron') || m.includes('nvidia')) return 'nemotron'
  if (m.includes('gemini')) return 'gemini'
  if (m.includes('qwen')) return 'qwen'
  if (m.includes('solar') || m.includes('upstage')) return 'solar'
  if (m.includes('minimax')) return 'minimax'
  if (m.includes('codex') || m.includes('gpt') || m.includes('openai') || /(^|[^a-z0-9])o[34]([^a-z0-9]|$)/.test(m)) return 'codex'
  if (m.includes('omniroute') || m.includes('free-hermes') || m.includes('hermes-smart') || m.includes('hermes-fast')) {
    // free-hermes-logic / -ui / etc.: fast only when the name says fast, otherwise smart.
    // -ui / -alt get their own colourway of the smart scholar, so every lane is distinct.
    return m.includes('fast') ? 'omni-fast' : m.includes('-ui') ? 'omni-ui' : m.includes('-alt') ? 'omni-alt' : 'omni-smart'
  }
  return 'robot'
}
function isMascot(entry) { return MASCOTS_ON && entry && entry.kind === 'agent' }

// Lateral v is mirrored on the x axis so that +v always lands on screen-right.
function mascotPos(o, u, v) {
  return o.ax === 'x' ? [o.x + o.sg * u, o.y - v] : [o.x + v, o.y + o.sg * u]
}

// Eye openness: closed for ~0.12 s every 4.1 s.
function mascotBlink(t) { const p = ((t % 4.1) + 4.1) % 4.1; return p < 0.12 ? 0.12 : 1 }

function mascotStarPath(c, x, y, R, pinch) {
  const q = R * pinch
  c.beginPath()
  c.moveTo(x, y - R)
  c.quadraticCurveTo(x + q, y - q, x + R, y)
  c.quadraticCurveTo(x + q, y + q, x, y + R)
  c.quadraticCurveTo(x - q, y + q, x - R, y)
  c.quadraticCurveTo(x - q, y - q, x, y - R)
  c.closePath()
}

function mascotSphere(c, x, y, r, col) {
  const g = c.createRadialGradient(x - r * 0.35, y - r * 0.42, r * 0.06, x, y, r * 1.04)
  g.addColorStop(0, shade(col, 0.45))
  g.addColorStop(0.42, col)
  g.addColorStop(1, shade(col, -0.4))
  fillEllipse(c, x, y, r, r * 1.04, g)
}

function mascotGlow(c, x, y, r, rgb, a) {
  const g = c.createRadialGradient(x, y, 0, x, y, r)
  g.addColorStop(0, 'rgba(' + rgb + ',' + a + ')')
  g.addColorStop(1, 'rgba(' + rgb + ',0)')
  c.fillStyle = g
  c.fillRect(x - r, y - r, r * 2, r * 2)
}

// Billboard face: eyes (with shine and blink) around a screen-space centre.
function mascotFace(g, x, y, sep, r, ink, smile) {
  const c = g.c, b = g.blink
  for (const k of [-1, 1]) {
    const ex = x + g.lx * sep * k, ey = y + g.ly * sep * k
    fillEllipse(c, ex, ey, r, r * 1.3 * b, ink)
    if (b > 0.5) fillEllipse(c, ex - r * 0.3, ey - r * 0.45, r * 0.38, r * 0.38, 'rgba(255,255,255,0.9)')
  }
  if (smile) {
    c.strokeStyle = ink; c.lineWidth = Math.max(1, r * 0.55); c.lineCap = 'round'
    c.beginPath(); c.arc(x, y + r * 1.2, r * 1.1, 0.25 * Math.PI, 0.75 * Math.PI); c.stroke()
  }
}

// Claude's asterisk mark, drawn on a face (y up).
function mascotBurst(c, x, y, R, col, lw) {
  c.strokeStyle = col; c.lineWidth = lw; c.lineCap = 'round'
  c.beginPath()
  for (let i = 0; i < 12; i++) {
    const a = i * Math.PI / 6 + 0.13, r = R * (i % 2 ? 0.72 : 1)
    c.moveTo(x + Math.cos(a) * R * 0.12, y + Math.sin(a) * R * 0.12)
    c.lineTo(x + Math.cos(a) * r, y + Math.sin(a) * r)
  }
  c.stroke()
}

function mascotRoundRect(c, x, y, w, h, r) {
  c.beginPath()
  c.moveTo(x + r, y); c.lineTo(x + w - r, y); c.quadraticCurveTo(x + w, y, x + w, y + r)
  c.lineTo(x + w, y + h - r); c.quadraticCurveTo(x + w, y + h, x + w - r, y + h)
  c.lineTo(x + r, y + h); c.quadraticCurveTo(x, y + h, x, y + h - r)
  c.lineTo(x, y + r); c.quadraticCurveTo(x, y, x + r, y); c.closePath()
}

// Shared OmniRoute 3-way junction badge: three tiny boxes meeting at a node, painted on a face.
function mascotBadge(g, cx, cz, s, col) {
  const c2 = g.c
  c2.strokeStyle = col; c2.fillStyle = col; c2.lineWidth = Math.max(0.02, s * 0.25); c2.lineCap = 'round'
  for (const a of [Math.PI / 2, Math.PI * 7 / 6, Math.PI * 11 / 6]) {
    const x = cx + Math.cos(a) * s, y = cz + Math.sin(a) * s
    c2.beginPath(); c2.moveTo(cx, cz); c2.lineTo(x, y); c2.stroke()
    c2.fillRect(x - s * 0.2, y - s * 0.2, s * 0.4, s * 0.4)
  }
  c2.fillRect(cx - s * 0.22, cz - s * 0.22, s * 0.44, s * 0.44)
}

function mascotBuild(kind, o, ph) {
  const parts = []
  const decals = []
  const B = (u, v, du, dv, z, h, col, k) => parts.push({ t: 'b', u, v, du, dv, z, h, col, k: k || 0 })
  const C = (u, v, z, h, r, col, k) => parts.push({ t: 'c', u, v, z, h, r, col, k: k || 0 })
  const P = (u, v, z, draw, k) => parts.push({ t: 'p', u, v, z, draw, k: k || 0 })
  const D = (face, f, z, draw) => decals.push({ face, fu: f, z, draw })
  const lg = o.sit ? 0 : 0.3
  const bz = o.z + lg + o.bob
  // Legs (4 = front/back pairs, 2 = biped) with feet. Drawn before the body.
  const legs = (n, a, b, w, h, col, foot) => {
    if (o.sit) return
    const list = n === 4 ? [[1, 1], [1, -1], [-1, 1], [-1, -1]] : [[0, 1], [0, -1]]
    for (const [su, sv] of list) {
      const p2 = ph + ((su || 1) * sv > 0 ? 0 : Math.PI)
      const sw = o.moving ? Math.sin(p2) : 0
      const lift = o.moving ? Math.max(0, Math.cos(p2)) * 0.09 : 0
      const uu = su * a + sw * 0.08
      B(uu, sv * b, w, w, o.z + lift, h + o.bob - lift, col, -1)
      if (foot) B(uu + 0.04, sv * b, w + 0.07, w + 0.03, o.z + lift, 0.07, foot, -0.95)
    }
  }
  // Side arms: swing when walking, tap when seated.
  const arms = (u, v, du, dv, z, h, col) => {
    for (const s of [-1, 1]) {
      const sw = o.moving ? Math.sin(ph + (s > 0 ? Math.PI : 0)) * 0.09 : 0
      const tap = o.sit ? Math.max(0, Math.sin(o.t * 11 + s * 1.7)) * 0.03 : Math.sin(o.t * 1.4 + s) * 0.012
      B(u + sw, s * v, du, dv, z + tap, h, col)
    }
  }
  // Rectangular eyes with blink and a shine pixel on the front face.
  const eyes = (fu, sep, z, w, h, ink, shine) => D('front', fu, z, (g) => {
    const c2 = g.c, hh = h * g.blink, cx = g.fl(0)
    for (const k of [-1, 1]) {
      const x = cx + k * sep
      c2.fillStyle = ink; c2.fillRect(x - w / 2, z - hh / 2, w, hh)
      if (shine && g.blink > 0.5) { c2.fillStyle = shine; c2.fillRect(x - w / 2 + w * 0.12, z + hh / 2 - w * 0.5, w * 0.36, w * 0.36) }
    }
  })
  // Dark visor band with two glowing pill eyes.
  const visorEyes = (fu, z, band, col) => D('front', fu, z, (g) => {
    const c2 = g.c, cx = g.fl(0), b = g.blink
    c2.fillStyle = band; mascotRoundRect(c2, cx - 0.3, z - 0.1, 0.6, 0.2, 0.07); c2.fill()
    c2.fillStyle = col
    for (const s of [-1, 1]) { mascotRoundRect(c2, cx + s * 0.13 - 0.07, z - 0.045 * b, 0.14, 0.09 * b, 0.03 * b); c2.fill() }
  })
  let top = bz + 0.8
  let shadow = 0.62

  if (kind === 'sonnet' || kind === 'opus') {
    // Claude Code's pixel mascot: wide block, two tall eyes, side arms, 4 legs.
    const k = kind === 'opus' ? 1.1 : 1
    const col = '#d97757', dk = shade(col, -0.24)
    legs(4, 0.2 * k, 0.33 * k, 0.15 * k, lg, dk, null)
    B(0, 0, 0.74 * k, 1.0 * k, bz, 0.6 * k, col)
    B(0, 0, 0.64 * k, 0.9 * k, bz + 0.6 * k, 0.035, shade(col, 0.05))
    arms(0, 0.58 * k, 0.24 * k, 0.17 * k, bz + 0.2 * k, 0.17 * k, shade(col, -0.05))
    eyes(0.37 * k, 0.21 * k, bz + 0.37 * k, 0.12 * k, 0.26 * k, '#2a140c', 'rgba(255,236,220,0.85)')
    D('front', 0.37 * k, bz + 0.2 * k, (g) => {
      g.c.fillStyle = 'rgba(255,140,120,0.35)'
      for (const s of [-1, 1]) g.c.fillRect(g.fl(0) + s * 0.33 * k - 0.06, bz + 0.2 * k - 0.025, 0.12, 0.05)
    })
    top = bz + 0.64 * k
    shadow = 0.7 * k
    if (kind === 'sonnet') {
      D('back', 0.37, bz + 0.4, (g) => mascotBurst(g.c, g.fl(0), bz + 0.4, 0.16 * (1 + (o.think ? 0.3 * (0.5 + 0.5 * Math.sin(o.t * 6)) : 0)), '#fbe9dc', 0.05))
    } else {
      const gold = '#f5c542', cape = '#5b2d8e'
      // Royal cape over the back, gold trim and the Claude mark in gold.
      const fl = (o.moving ? 0.05 + Math.sin(ph * 0.9) * 0.03 : 0) + Math.sin(o.t * 4) * 0.015
      B(-0.43 - fl, 0, 0.06, 1.04, bz + 0.05, 0.64, cape)
      B(-0.44 - fl, 0, 0.08, 1.06, bz + 0.03, 0.06, gold)
      B(-0.38, 0, 0.1, 1.04, bz + 0.62, 0.06, gold)
      D('back', 0.47 + fl, bz + 0.44, (g) => mascotBurst(g.c, g.fl(0), bz + 0.44, 0.17, gold, 0.05))
      // Crown: gold band, five points, gems.
      const cz = bz + 0.66 * k
      B(0, 0, 0.5, 0.72, cz, 0.12, gold)
      for (const [u, v] of [[0.2, -0.31], [0.2, 0.31], [-0.2, -0.31], [-0.2, 0.31], [0.2, 0], [-0.2, 0]])
        B(u, v, 0.1, 0.1, cz + 0.12, 0.12, shade(gold, 0.08))
      D('front', 0.25, cz + 0.06, (g) => {
        const c2 = g.c, cx = g.fl(0)
        c2.fillStyle = '#e0314b'; c2.beginPath(); c2.arc(cx, cz + 0.06, 0.045, 0, 7); c2.fill()
        c2.fillStyle = '#3a7bff'
        for (const s of [-1, 1]) { c2.beginPath(); c2.arc(cx + s * 0.2, cz + 0.06, 0.03, 0, 7); c2.fill() }
      })
      top = cz + 0.26
    }
  } else if (kind === 'deepseek') {
    // DeepSeek's whale: blue body, white belly, raised tail flukes, spout.
    const blue = '#4d6bfe', dk = '#3146c4', belly = '#e6ebff'
    const lw = o.sit ? 0 : 0.2
    const wz = o.z + lw + o.bob
    const wag = o.moving ? Math.sin(ph) * 0.08 : Math.sin(o.t * 1.6) * 0.05
    const pad = o.moving ? Math.sin(ph) * 0.05 : Math.sin(o.t * 2) * 0.02
    legs(4, 0.3, 0.2, 0.15, lw, dk, null)
    B(0.06, 0, 0.94, 0.72, wz, 0.13, belly)
    B(0.06, 0, 0.94, 0.72, wz + 0.13, 0.38, blue)
    B(0.02, 0, 0.78, 0.56, wz + 0.51, 0.08, shade(blue, 0.04))
    B(0.6, 0, 0.14, 0.6, wz + 0.02, 0.11, belly)
    B(0.6, 0, 0.14, 0.6, wz + 0.13, 0.3, blue)
    B(-0.5, 0, 0.18, 0.42, wz + 0.16, 0.3, blue)
    B(-0.62, 0, 0.14, 0.26, wz + 0.3, 0.32, dk)
    for (const s of [-1, 1]) {
      B(-0.64, s * 0.19 + wag, 0.16, 0.3, wz + 0.6, 0.07, dk)
      B(-0.64, s * 0.38 + wag, 0.13, 0.12, wz + 0.65, 0.07, dk)
      B(0.2, s * 0.42, 0.26, 0.12, wz + 0.17 + pad * s, 0.07, dk)
    }
    D('side', 0.4, wz + 0.38, null)
    decals[decals.length - 1].u = 0.46
    decals[decals.length - 1].draw = (g) => {
      g.c.fillStyle = '#fff'; g.c.beginPath(); g.c.ellipse(g.cu, g.cz, 0.07, 0.08 * g.blink, 0, 0, 7); g.c.fill()
      g.c.fillStyle = '#0b1020'; g.c.beginPath(); g.c.arc(g.cu + g.dir * 0.02, g.cz, 0.04 * g.blink, 0, 7); g.c.fill()
    }
    D('front', 0.67, wz + 0.33, (g) => {
      const c2 = g.c, cx = g.fl(0), z = wz + 0.33
      for (const s of [-1, 1]) {
        c2.fillStyle = '#fff'; c2.beginPath(); c2.ellipse(cx + s * 0.17, z, 0.07, 0.085 * g.blink, 0, 0, 7); c2.fill()
        c2.fillStyle = '#0b1020'; c2.beginPath(); c2.ellipse(cx + s * 0.16, z - 0.01, 0.042, 0.052 * g.blink, 0, 0, 7); c2.fill()
      }
      c2.strokeStyle = '#1d2a80'; c2.lineWidth = 0.035; c2.lineCap = 'round'
      c2.beginPath(); c2.arc(cx, z + 0.04, 0.12, 1.15 * Math.PI, 1.85 * Math.PI); c2.stroke()
    })
    // Water spout every few seconds.
    P(0.12, 0, wz + 0.62, (g) => {
      const p = o.sinceFinish != null ? o.sinceFinish / 1.6 : ((o.t + 1.5) % 7) / 1.4
      if (p > 1) return
      const c2 = g.c, s = g.s
      for (let i = 0; i < 5; i++) {
        const a = (i - 2) * 0.35, d = p * 0.28 * s
        fillEllipse(c2, g.x + Math.sin(a) * d, g.y - d * 1.2 * Math.cos(a) - 0.05 * s, 0.035 * s * (1.2 - p * 0.6), 0.045 * s * (1.2 - p * 0.6), 'rgba(170,220,255,' + (0.9 - p * 0.6) + ')')
      }
    })
    top = wz + 0.72
    shadow = 0.8
  } else if (kind === 'kimi') {
    // Kimi (Moonshot): midnight body, glowing visor, crescent moon and blue dot.
    const navy = '#22305c', dk = '#141c38'
    legs(2, 0, 0.2, 0.17, lg, dk, '#0b1226')
    B(0, 0, 0.78, 0.8, bz, 0.64, navy)
    B(0, 0, 0.66, 0.68, bz + 0.64, 0.05, shade(navy, 0.12))
    arms(0, 0.47, 0.2, 0.14, bz + 0.16, 0.22, dk)
    D('front', 0.39, bz + 0.4, (g) => {
      const c2 = g.c, cx = g.fl(0), z = bz + 0.4
      c2.fillStyle = '#080d1f'; mascotRoundRect(c2, cx - 0.31, z - 0.12, 0.62, 0.26, 0.08); c2.fill()
      c2.fillStyle = '#6fd6ff'
      for (const s of [-1, 1]) { mascotRoundRect(c2, cx + s * 0.13 - 0.055, z - 0.07 * g.blink + 0.01, 0.11, 0.14 * g.blink, 0.04 * g.blink); c2.fill() }
      c2.fillStyle = '#1783ff'; c2.beginPath(); c2.arc(cx + 0.27, z + 0.19, 0.05, 0, 7); c2.fill()
    })
    D('back', 0.39, bz + 0.38, (g) => {
      const c2 = g.c, cx = g.fl(0), z = bz + 0.38
      c2.save(); c2.beginPath(); c2.arc(cx, z, 0.17, 0, 7); c2.clip()
      c2.fillStyle = '#cfe3ff'; c2.beginPath(); c2.arc(cx, z, 0.17, 0, 7); c2.arc(cx + 0.08, z + 0.05, 0.15, 0, 7, true); c2.fill('evenodd'); c2.restore()
    })
    // Crescent moon floating over the head, with the Kimi blue dot orbiting.
    const mz = bz + 0.98 + Math.sin(o.t * 1.8) * 0.03
    P(0, 0, mz, (g) => {
      const c2 = g.c, R = 0.24 * g.s, x = g.x, y = g.y
      mascotGlow(c2, x, y, R * 1.9, '150,200,255', 0.28)
      c2.save(); c2.translate(x, y); c2.rotate(-0.35 + Math.sin(o.t * 1.1) * 0.12)
      c2.beginPath(); c2.arc(0, 0, R, 0, 7); c2.clip()
      const gm = c2.createLinearGradient(-R, -R, R, R)
      gm.addColorStop(0, '#f4f8ff'); gm.addColorStop(1, '#9cc3ff')
      c2.fillStyle = gm; c2.beginPath(); c2.arc(0, 0, R, 0, 7); c2.arc(R * (1.05 - 0.7 * o.prog), -R * 0.12, R * 0.86, 0, 7, true); c2.fill('evenodd')
      c2.restore()
      const a = o.t * 1.6
      fillEllipse(c2, x + Math.cos(a) * R * 1.35, y + Math.sin(a) * R * 0.55, R * 0.22, R * 0.22, '#1f8bff')
    }, 0.5)
    top = mz + 0.26
    shadow = 0.6
  } else if (kind === 'glm') {
    // Z.ai / GLM: two-tier teal robot, visor, Z crest standing on the head.
    const teal = '#2fd0a4', dk = '#15836a', zc = '#eafff8'
    legs(2, 0, 0.17, 0.16, lg, dk, '#0c5544')
    B(0, 0, 0.56, 0.64, bz, 0.36, shade(teal, -0.12))
    B(0, 0, 0.24, 0.24, bz + 0.36, 0.05, dk)
    B(0, 0, 0.72, 0.82, bz + 0.41, 0.4, teal)
    arms(0, 0.41, 0.16, 0.14, bz + 0.06, 0.26, dk)
    const zLetter = (g, x, z, s, col, lw) => {
      const c2 = g.c
      c2.strokeStyle = col; c2.lineWidth = lw; c2.lineJoin = 'round'; c2.lineCap = 'round'
      c2.beginPath(); c2.moveTo(x - s, z + s); c2.lineTo(x + s, z + s); c2.lineTo(x - s, z - s); c2.lineTo(x + s, z - s); c2.stroke()
    }
    visorEyes(0.36, bz + 0.61, '#053027', '#b8fff0')
    D('front', 0.28, bz + 0.19, (g) => zLetter(g, g.fl(0), bz + 0.19, 0.08, zc, 0.04))
    D('back', 0.36, bz + 0.6, (g) => zLetter(g, g.fl(0), bz + 0.6, 0.11, '#0b4a3b', 0.05))
    const zt = bz + 0.81
    B(0, 0, 0.1, 0.4, zt, 0.07, zc)
    B(0, 0, 0.1, 0.4, zt + 0.25, 0.07, zc)
    B(0, -0.11, 0.1, 0.12, zt + 0.06, 0.07, zc)
    B(0, 0, 0.1, 0.12, zt + 0.12, 0.07, zc)
    B(0, 0.11, 0.1, 0.12, zt + 0.18, 0.07, zc)
    top = zt + 0.34
    shadow = 0.6
  } else if (kind === 'nemotron') {
    // NVIDIA Nemotron: green cube, black face plate with the NVIDIA-style eye,
    // GPU heat-sink fins on top.
    const g1 = '#76b900', dk = '#1d2414'
    legs(2, 0, 0.22, 0.19, lg, shade(g1, -0.38), dk)
    B(0, 0, 0.82, 0.86, bz, 0.7, g1)
    arms(0, 0.5, 0.24, 0.14, bz + 0.16, 0.3, '#2b3420')
    for (const v of [-0.3, -0.15, 0, 0.15, 0.3]) B(0, v, 0.62, 0.06, bz + 0.7, 0.12, '#2a3320')
    D('front', 0.41, bz + 0.4, (g) => {
      const c2 = g.c, cx = g.fl(0), z = bz + 0.4, b = g.blink
      c2.fillStyle = '#0d1109'; mascotRoundRect(c2, cx - 0.34, z - 0.2, 0.68, 0.42, 0.07); c2.fill()
      c2.fillStyle = g1; c2.beginPath(); c2.ellipse(cx, z, 0.26, 0.15 * b, 0, 0, 7); c2.fill()
      c2.fillStyle = '#0d1109'; c2.beginPath(); c2.ellipse(cx + 0.02, z, 0.18, 0.1 * b, 0, 0, 7); c2.fill()
      c2.strokeStyle = g1; c2.lineWidth = 0.04
      c2.beginPath(); c2.ellipse(cx + 0.03, z, 0.1, 0.055 * b, 0, 0.4, 5.6); c2.stroke()
      c2.fillStyle = '#c9ff5a'; c2.beginPath(); c2.arc(cx + 0.04, z, 0.035 * b, 0, 7); c2.fill()
    })
    D('back', 0.41, bz + 0.4, (g) => {
      const c2 = g.c, cx = g.fl(0), z = bz + 0.4
      c2.fillStyle = '#20290f'
      for (let i = -2; i <= 2; i++) c2.fillRect(cx - 0.26, z + i * 0.09 - 0.02, 0.52, 0.04)
    })
    top = bz + 0.84
    shadow = 0.68
  } else if (kind === 'gemini') {
    // Gemini: a floating four-point sparkle with the blue-purple-rose gradient.
    const hz = o.z + (o.sit ? 0.5 : 0.72) + Math.sin(o.t * 2.2) * 0.04 + o.bob
    P(0, 0, hz, (g) => {
      const c2 = g.c, R = 0.62 * g.s
      const lean = o.moving ? 0.16 * (g.fx >= 0 ? 1 : -1) : Math.sin(o.t * 1.3) * 0.05
      mascotGlow(c2, g.x, g.y, R * 1.35, '140,130,240', 0.22)
      c2.save(); c2.translate(g.x, g.y); c2.rotate(lean)
      mascotStarPath(c2, R * 0.07, R * 0.08, R, 0.2); c2.fillStyle = '#2a2670'; c2.fill()
      const gr = c2.createLinearGradient(-R * 0.6, R * 0.6, R * 0.6, -R * 0.6)
      gr.addColorStop(0, '#4796e3'); gr.addColorStop(0.55, '#9177c7'); gr.addColorStop(1, '#d6707e')
      mascotStarPath(c2, 0, 0, R, 0.2); c2.fillStyle = gr; c2.fill()
      mascotStarPath(c2, -R * 0.08, -R * 0.12, R * 0.4, 0.2); c2.fillStyle = 'rgba(255,255,255,0.28)'; c2.fill()
      if (g.front) mascotFace(g, g.fx * R * 0.1, g.fy * R * 0.1 + R * 0.02, R * 0.15, R * 0.065, '#1b1446', true)
      c2.restore()
      const a = o.t * (1.4 + 3.5 * o.rate), tw = 0.6 + 0.4 * Math.sin(o.t * 5)
      mascotStarPath(c2, g.x + Math.cos(a) * R * 0.95, g.y + Math.sin(a) * R * 0.45 - R * 0.2, R * 0.16 * tw, 0.12)
      c2.fillStyle = '#e8e2ff'; c2.fill()
    })
    top = hz + 0.6
    shadow = 0.5
  } else if (kind === 'qwen') {
    // Qwen: violet capsule with a Q ring face, Q tail and antenna.
    const vio = '#6c4cff', light = '#c4b5ff'
    legs(2, 0, 0.18, 0.16, lg, shade(vio, -0.38), '#24186a')
    C(0, 0, bz, 0.7, 0.4, vio)
    C(0, 0, bz + 0.7, 0.05, 0.31, '#9a85ff')
    C(0, 0, bz + 0.75, 0.15, 0.025, light)
    P(0, 0, bz + 0.95, (g) => { mascotGlow(g.c, g.x, g.y, 0.16 * g.s, '200,180,255', 0.5); mascotSphere(g.c, g.x, g.y, 0.065 * g.s, '#e0d6ff') })
    arms(0, 0.43, 0.16, 0.12, bz + 0.22, 0.2, shade(vio, -0.3))
    const ring = (g, cx, z, eyes) => {
      const c2 = g.c
      c2.strokeStyle = '#f4f0ff'; c2.lineWidth = 0.055; c2.lineCap = 'round'
      c2.beginPath(); c2.arc(cx, z, 0.17, 0, 7); c2.stroke()
      c2.beginPath(); c2.moveTo(cx + 0.08, z - 0.08); c2.lineTo(cx + 0.24, z - 0.24); c2.stroke()
      if (!eyes) return
      c2.fillStyle = '#1a0f4d'
      for (const s of [-1, 1]) { c2.beginPath(); c2.ellipse(cx + s * 0.065, z + 0.02, 0.035, 0.05 * g.blink, 0, 0, 7); c2.fill() }
    }
    D('front', 0.3, bz + 0.42, (g) => ring(g, g.fl(0), bz + 0.42, true))
    D('back', 0.3, bz + 0.42, (g) => ring(g, g.fl(0), bz + 0.42, false))
    top = bz + 1.0
    shadow = 0.58
  } else if (kind === 'solar') {
    // Upstage Solar: a round sun with rotating rays and a happy face.
    legs(2, 0, 0.17, 0.15, lg, '#c4660a', '#7d3e05')
    const sz = bz + 0.4
    P(0, 0, sz, (g) => {
      const c2 = g.c, R = 0.4 * g.s, x = g.x, y = g.y
      mascotGlow(c2, x, y, R * 1.9, '255,180,60', 0.22)
      const gr = c2.createRadialGradient(x, y, R, x, y, R * 1.55)
      gr.addColorStop(0, '#ffd56a'); gr.addColorStop(1, '#ff8a1f')
      c2.fillStyle = gr; c2.beginPath()
      for (let i = 0; i < 10; i++) {
        const a = i * Math.PI / 5 + o.t * (0.35 + 1.2 * o.rate), r1 = R * (i % 2 ? 1.38 : 1.55) * (1 + 0.16 * o.rate * Math.sin(o.t * 7 + i)), w = 0.2
        c2.moveTo(x + Math.cos(a - w) * R * 0.95, y + Math.sin(a - w) * R * 0.95)
        c2.lineTo(x + Math.cos(a) * r1, y + Math.sin(a) * r1)
        c2.lineTo(x + Math.cos(a + w) * R * 0.95, y + Math.sin(a + w) * R * 0.95)
      }
      c2.fill()
      mascotSphere(c2, x, y, R, '#ffa53d')
      if (g.front) {
        const fx = x + g.fx * R * 0.42, fy = y + g.fy * R * 0.42 - R * 0.12
        for (const s of [-1, 1]) fillEllipse(c2, fx + g.lx * R * 0.55 * s, fy + g.ly * R * 0.55 * s + R * 0.32, R * 0.14, R * 0.09, 'rgba(255,90,90,0.4)')
        mascotFace(g, fx, fy, R * 0.3, R * 0.1, '#4a2000', true)
      }
    })
    top = sz + 0.52
    shadow = 0.55
  } else if (kind === 'minimax') {
    // MiniMax: a living equaliser, five dancing bars behind a visor.
    const cs = ['#ff3b6b', '#ff4f5c', '#ff6a4a', '#ff873a', '#ffa733']
    legs(2, 0, 0.2, 0.15, lg, '#5a1f3a', '#38101f')
    B(0, 0, 0.56, 0.98, bz, 0.1, '#4a1a36')
    const sp = (o.sit ? 5.5 : 3.2) * (1 + 1.3 * o.rate)
    let hi = 0
    for (let i = 0; i < 5; i++) {
      const h = 0.5 + 0.42 * Math.abs(Math.sin(o.t * sp + i * 1.25))
      hi = Math.max(hi, h)
      B(0, -0.38 + i * 0.19, 0.46, 0.16, bz + 0.1, h, cs[i])
    }
    arms(0, 0.55, 0.18, 0.12, bz + 0.12, 0.2, '#b8325a')
    D('front', 0.23, bz + 0.36, (g) => {
      const c2 = g.c, cx = g.fl(0), z = bz + 0.36
      c2.fillStyle = '#2a0c1c'; mascotRoundRect(c2, cx - 0.44, z - 0.1, 0.88, 0.2, 0.08); c2.fill()
      c2.fillStyle = '#fff'
      for (const s of [-1, 1]) { mascotRoundRect(c2, cx + s * 0.19 - 0.08, z - 0.06 * g.blink, 0.16, 0.12 * g.blink, 0.05 * g.blink); c2.fill() }
    })
    D('back', 0.23, bz + 0.36, (g) => { g.c.fillStyle = '#2a0c1c'; mascotRoundRect(g.c, g.fl(0) - 0.44, bz + 0.26, 0.88, 0.2, 0.08); g.c.fill() })
    top = bz + 0.1 + hi
    shadow = 0.62
  } else if (kind === 'codex') {
    // OpenAI Codex: the OpenAI blossom itself as a chubby glossy mascot. Six interlocked
    // stadium links woven around a mint face hub, kawaii face, nub hands and feet.
    // The knot turns slowly, spins up and pulses while thinking, and rests while asleep.
    const ink = '#0f3d3a', plate = '#dff7ef', shell = '#eefaf5', shellDk = '#a9dccb', mint = '#2fbf9a'
    // Block body (legs, torso, collar, arms) so the character is a solid 3D figure from every
    // side, with the blossom knot riding on top as its head.
    legs(2, 0, 0.16, 0.15, lg, shellDk, ink)
    B(0, 0, 0.56, 0.6, bz, 0.4, shell)
    B(0, 0, 0.6, 0.64, bz + 0.4, 0.05, mint)
    arms(0, 0.38, 0.14, 0.14, bz + 0.12, 0.22, shellDk)
    D('front', 0.28, bz + 0.2, (g) => {
      const c2 = g.c, cx = g.fl(0), q = 0.06
      c2.strokeStyle = mint; c2.lineWidth = 0.03; c2.lineCap = 'round'; c2.lineJoin = 'round'
      c2.beginPath()
      c2.moveTo(cx - q * 0.9, bz + 0.2 + q); c2.lineTo(cx - q * 1.8, bz + 0.2); c2.lineTo(cx - q * 0.9, bz + 0.2 - q)
      c2.moveTo(cx + q * 0.9, bz + 0.2 + q); c2.lineTo(cx + q * 1.8, bz + 0.2); c2.lineTo(cx + q * 0.9, bz + 0.2 - q)
      c2.moveTo(cx + q * 0.35, bz + 0.2 + q * 1.1); c2.lineTo(cx - q * 0.35, bz + 0.2 - q * 1.1)
      c2.stroke()
    })
    const kz = bz + 0.45 + 0.3
    P(0, 0, kz, (g) => {
      const c2 = g.c, R = 0.36 * g.s, br = Math.sin(o.t * (o.sleep ? 1.3 : 2.1)) * 0.025
      const x = g.x, y = g.y - br * R
      const wob = o.moving ? Math.sin(ph) * 0.08 : Math.sin(o.t * 1.5) * 0.035
      const spin = o.sleep ? 0 : o.t * (o.think ? 1.6 : 0.22)
      const puff = 1 + (o.think ? 0.06 * Math.sin(o.t * 8) : 0)
      c2.save(); c2.translate(x, y); c2.rotate(wob); c2.scale(1 + br, 1 - br)
      const pg = c2.createRadialGradient(-R * 0.15, -R * 0.2, R * 0.05, 0, 0, R * 0.7)
      pg.addColorStop(0, '#ffffff'); pg.addColorStop(1, plate)
      c2.fillStyle = pg; c2.beginPath(); c2.arc(0, 0, R * 0.62, 0, 7); c2.fill()
      const sg = c2.createLinearGradient(-R, -R, R, R)
      sg.addColorStop(0, '#ffffff'); sg.addColorStop(0.55, '#effcf7'); sg.addColorStop(1, '#a9e3d3')
      // One link, optionally clipped (link frame, units of R) to fake the over/under weave.
      const link = (i, cl) => {
        c2.save(); c2.rotate(spin + i * Math.PI / 3); c2.translate(0.25 * R, -0.6 * R * puff)
        if (cl) { c2.beginPath(); c2.rect(cl[0] * R, cl[1] * R, cl[2] * R, cl[3] * R); c2.clip() }
        const L = 1.1 * R, r = 0.25 * R
        c2.beginPath(); c2.moveTo(-L / 2 + r, -r); c2.lineTo(L / 2 - r, -r); c2.arc(L / 2 - r, 0, r, -Math.PI / 2, Math.PI / 2)
        c2.lineTo(-L / 2 + r, r); c2.arc(-L / 2 + r, 0, r, Math.PI / 2, Math.PI * 1.5); c2.closePath()
        c2.lineJoin = 'round'; c2.strokeStyle = ink; c2.lineWidth = 0.29 * R; c2.stroke()
        c2.strokeStyle = sg; c2.lineWidth = 0.21 * R; c2.stroke()
        c2.restore()
      }
      for (let i = 0; i < 6; i++) link(i)
      link(0, [-2, 0, 2, 2])
      for (let i = 0; i < 6; i++) link(i, [0, -2, 2, 2])
      c2.restore()
      fillEllipse(c2, x - R * 0.5, y - R * 0.55, R * 0.16, R * 0.08, 'rgba(255,255,255,0.55)')
      if (g.front) {
        // Kawaii face on a round hub over the knot's centre, nudged toward the facing direction.
        const fx = x + g.fx * R * 0.1, fy = y + g.fy * R * 0.1 + R * 0.02
        fillEllipse(c2, fx, fy + R * 0.04, R * 0.47, R * 0.43, ink)
        const hg = c2.createRadialGradient(fx - R * 0.12, fy - R * 0.12, R * 0.04, fx, fy, R * 0.45)
        hg.addColorStop(0, '#ffffff'); hg.addColorStop(1, '#cdf1e6')
        fillEllipse(c2, fx, fy + R * 0.04, R * 0.42, R * 0.38, hg)
        for (const s of [-1, 1]) fillEllipse(c2, fx + s * R * 0.3, fy + R * 0.17, R * 0.09, R * 0.055, 'rgba(255,120,150,0.55)')
        c2.strokeStyle = ink; c2.fillStyle = ink; c2.lineCap = 'round'; c2.lineWidth = Math.max(1, R * 0.07)
        for (const s of [-1, 1]) {
          const ex = fx + s * R * 0.19, ey = fy - R * 0.04
          if (o.sleep || g.blink < 0.5) { c2.beginPath(); c2.arc(ex, ey - R * 0.03, R * 0.09, 0.15 * Math.PI, 0.85 * Math.PI); c2.stroke(); continue }
          fillEllipse(c2, ex, ey, R * 0.12, R * 0.16, ink)
          fillEllipse(c2, ex - R * 0.04, ey - R * 0.065, R * 0.05, R * 0.055, '#ffffff')
          fillEllipse(c2, ex + R * 0.045, ey + R * 0.065, R * 0.024, R * 0.024, 'rgba(255,255,255,0.85)')
        }
        if (o.think) { c2.beginPath(); c2.ellipse(fx, fy + R * 0.2, R * 0.05, R * 0.065, 0, 0, 7); c2.stroke() }
        else { c2.beginPath(); c2.arc(fx, fy + R * 0.12, R * 0.07, 0.2 * Math.PI, 0.8 * Math.PI); c2.stroke() }
      }
      if (o.sleep) return
      // Floating `</>` glyph and a twinkling sparkle.
      const gx = x + R * 0.95, gy = y - R * (1.05 + 0.08 * Math.sin(o.t * 2)), q = R * 0.13
      c2.globalAlpha = 0.65 + 0.35 * Math.sin(o.t * 3)
      c2.strokeStyle = '#7fffe6'; c2.lineWidth = Math.max(1, R * 0.06); c2.lineJoin = 'round'
      c2.beginPath()
      c2.moveTo(gx - q * 0.9, gy - q); c2.lineTo(gx - q * 1.8, gy); c2.lineTo(gx - q * 0.9, gy + q)
      c2.moveTo(gx + q * 0.9, gy - q); c2.lineTo(gx + q * 1.8, gy); c2.lineTo(gx + q * 0.9, gy + q)
      c2.moveTo(gx + q * 0.35, gy - q * 1.1); c2.lineTo(gx - q * 0.35, gy + q * 1.1)
      c2.stroke()
      c2.globalAlpha = 1
      const tw = 0.5 + 0.5 * Math.sin(o.t * 4.3 + 1)
      mascotStarPath(c2, x - R * 0.95, y - R * 0.85, R * 0.12 * (0.4 + 0.6 * tw), 0.15); c2.fillStyle = '#e8fff8'; c2.fill()
    })
    top = kz + 0.5
    shadow = 0.55
  } else if (kind === 'omni-smart' || kind === 'omni-ui' || kind === 'omni-alt') {
    // OmniRoute Smart: indigo block scholar. Stacked glossy blocks, gold round glasses, a gold
    // route band, a junction node on the head and a halo with three cubes orbiting it.
    // The -ui lane wears magenta, the -alt lane teal.
    const pal = kind === 'omni-ui' ? ['#c2459f', '#6e1a5a', '#e86cc4'] : kind === 'omni-alt' ? ['#1f9d78', '#0b5541', '#39c99b'] : ['#5b47d8', '#2a1d86', '#7b68ee']
    const ind = pal[0], indDk = pal[1], indHi = pal[2], gold = '#f5c542', ink = '#1a1446'
    const z1 = bz + 0.18, z2 = bz + 0.44, hz = bz + 0.57, topH = bz + 0.7
    const haloZ = bz + 0.92 + Math.sin(o.t * 1.6) * 0.02
    const spd = o.sleep ? 0 : (o.think ? 1.5 : 0.55) + 1.2 * o.rate
    legs(2, 0, 0.2, 0.16, lg, indDk, ink)
    B(0, 0, 0.84, 0.84, bz, 0.18, indDk)                  // wide base block
    B(0, 0, 0.7, 0.72, z1, 0.26, ind)                     // narrower middle block
    B(0, 0, 0.76, 0.74, z2, 0.26, indHi)                  // head block
    // Gold route band: a thin box ring around the middle block.
    const bandZ = z1 + 0.1
    B(0.36, 0, 0.05, 0.8, bandZ, 0.05, gold, 0.02); B(-0.36, 0, 0.05, 0.8, bandZ, 0.05, gold, 0.02)
    B(0, 0.36, 0.8, 0.05, bandZ, 0.05, gold, 0.02); B(0, -0.36, 0.8, 0.05, bandZ, 0.05, gold, 0.02)
    // Stubby block arms: calm taps at the desk, swing on the walk, one hand to the chin when pondering.
    for (const s of [-1, 1]) {
      if (s > 0 && o.think && !o.moving) continue
      const sw = o.moving ? Math.sin(ph + (s > 0 ? Math.PI : 0)) * 0.1 : 0
      const tap = o.sit ? Math.max(0, Math.sin(o.t * 5 + s * 1.7)) * 0.03 : Math.sin(o.t * 1.1 + s) * 0.012
      B(sw, s * 0.5, 0.15, 0.15, z1 + 0.04 + tap, 0.22, indDk)
    }
    if (o.think && !o.moving) B(0.42, 0.24, 0.12, 0.12, bz + 0.36, 0.12, indHi, 0.1)
    // Glowing junction node on the head: a small cube with three thin branch boxes.
    B(0, 0, 0.13, 0.13, topH, 0.13, '#ffd45e', 0.02)
    B(0.12, 0, 0.14, 0.04, topH + 0.05, 0.04, gold)
    B(0, 0.12, 0.04, 0.14, topH + 0.05, 0.04, gold)
    B(0, -0.12, 0.04, 0.14, topH + 0.05, 0.04, gold)
    P(0, 0, topH + 0.1, (g) => mascotGlow(g.c, g.x, g.y, 0.2 * g.s, '255,214,110', 0.45 + 0.25 * Math.sin(o.t * (o.think ? 5 : 1.8))), 0.05)
    // Gold halo ring (24 thin boxes) with three cubes orbiting it.
    for (let i = 0; i < 20; i++) {
      const a = i * Math.PI / 10 + o.t * 0.2
      B(Math.cos(a) * 0.38, Math.sin(a) * 0.38, 0.06, 0.06, haloZ, 0.05, gold, 0.03)
    }
    for (let i = 0; i < 3; i++) {
      const a = o.t * spd + i * Math.PI * 2 / 3
      B(Math.cos(a) * 0.38, Math.sin(a) * 0.38, 0.09, 0.09, haloZ + Math.sin(a) * 0.1, 0.09, i ? '#ffe39a' : '#bfa8ff', 0.04)
    }
    // Face on the head: gold round glasses, blush, smile (or an "o" while pondering), closed eyes when asleep.
    D('front', 0.385, hz, (g) => {
      const c2 = g.c, cx = g.fl(0), b = g.blink
      c2.strokeStyle = gold; c2.lineWidth = 0.03; c2.lineCap = 'round'
      c2.beginPath(); c2.moveTo(cx - 0.05, hz + 0.01); c2.lineTo(cx + 0.05, hz + 0.01); c2.stroke()
      for (const s of [-1, 1]) {
        const ex = cx + s * 0.17
        c2.fillStyle = 'rgba(210,225,255,0.16)'; c2.beginPath(); c2.arc(ex, hz, 0.12, 0, 7); c2.fill()
        c2.strokeStyle = gold; c2.beginPath(); c2.arc(ex, hz, 0.12, 0, 7); c2.stroke()
        if (o.sleep || b < 0.5) {
          c2.strokeStyle = '#e9e3ff'; c2.beginPath(); c2.arc(ex, hz - 0.02, 0.05, 0.15 * Math.PI, 0.85 * Math.PI); c2.stroke()
        } else {
          c2.fillStyle = '#120c33'; c2.beginPath(); c2.ellipse(ex, hz, 0.06, 0.075 * b, 0, 0, 7); c2.fill()
          c2.fillStyle = '#fff'; c2.beginPath(); c2.arc(ex - 0.02, hz + 0.03 * b, 0.02, 0, 7); c2.fill()
        }
      }
      c2.fillStyle = 'rgba(255,130,170,0.55)'
      for (const s of [-1, 1]) { c2.beginPath(); c2.ellipse(cx + s * 0.27, hz - 0.08, 0.06, 0.035, 0, 0, 7); c2.fill() }
      c2.strokeStyle = '#120c33'; c2.lineWidth = 0.025; c2.beginPath()
      if (o.think) c2.arc(cx, hz - 0.07, 0.03, 0, 7)
      else c2.arc(cx, hz - 0.06, 0.06, 1.15 * Math.PI, 1.85 * Math.PI)
      c2.stroke()
    })
    // Shared junction badge on the chest.
    D('front', 0.42, bz + 0.09, (g) => mascotBadge(g, g.fl(0), bz + 0.09, 0.07, gold))
    top = haloZ + 0.1
    shadow = 0.6
  } else if (kind === 'omni-fast') {
    // OmniRoute Fast: slim cyan block speedster. Lime lightning crest, swept-back fins, a lime
    // racing stripe, eager face, lime sneakers, speed streaks while running, sparks at the desk.
    const cy = '#2fd8f2', cyDk = '#0a7f9e', cyHi = '#45e3fa', lime = '#b8ff3c', ink = '#04262e'
    const hop = o.moving || o.sit || o.sleep ? 0 : Math.abs(Math.sin(o.t * 4.4)) * 0.07
    const lh = lg + hop, b0 = bz + hop                    // body base, lifted by the idle hop
    const lean = o.moving ? 0.05 : 0
    const fast = o.sleep ? 0 : 1 + 2 * o.rate
    const topB = b0 + 0.72                                // top of the head block
    // Quick-stride legs with lime sneakers (seated: hidden).
    if (!o.sit) for (const s of [-1, 1]) {
      const p2 = ph * 1.4 + (s > 0 ? Math.PI : 0)
      const sw = o.moving ? Math.sin(p2) : 0
      const lift = o.moving ? Math.max(0, Math.cos(p2)) * 0.12 : 0
      B(sw * 0.1, s * 0.15, 0.13, 0.13, o.z + lift, lh + o.bob - lift, cyDk, -1)
      B(sw * 0.1 + 0.03, s * 0.15, 0.2, 0.16, o.z + lift, 0.07, lime, -0.95)
    }
    // Speed streaks trailing behind while running.
    if (o.moving && !o.sleep) for (let i = 0; i < 3; i++) {
      const k = (o.t * 3 * fast + i * 0.37) % 1
      B(-0.36 - k * 0.45, (i - 1) * 0.16, 0.2 - k * 0.1, 0.03, b0 + 0.14 + i * 0.16, 0.03, i % 2 ? lime : cy, 0.1)
    }
    // Slim tall body, head block, swept-back fins and the lime racing stripe.
    B(lean * 0.5, 0, 0.52, 0.6, b0, 0.46, cy)
    B(lean, 0, 0.6, 0.66, b0 + 0.46, 0.26, cyHi)
    for (const s of [-1, 1]) {
      B(-0.14 + lean, s * 0.36, 0.16, 0.08, b0 + 0.5, 0.18, cyDk)
      B(-0.3 + lean, s * 0.46, 0.14, 0.07, b0 + 0.6, 0.14, cy)
    }
    B(0.265, 0, 0.04, 0.12, b0 + 0.06, 0.38, lime)
    // Lime lightning-bolt crest: four stacked boxes zig-zagging up the head.
    for (const [u, dz] of [[-0.04, 0], [0.05, 0.08], [-0.02, 0.16], [0.04, 0.24]]) B(u + lean, 0, 0.12, 0.09, topB + dz, 0.08, lime, 0.05)
    P(lean, 0, topB + 0.36, (g) => { if (!o.sleep) mascotGlow(g.c, g.x, g.y, 0.18 * g.s, '184,255,60', 0.35 + 0.3 * Math.sin(o.t * 11)) }, 0.05)
    // Arms: pumping on the run, a blur of taps at the desk.
    for (const s of [-1, 1]) {
      const sw = o.moving ? Math.sin(ph * 1.4 + (s > 0 ? Math.PI : 0)) * 0.14 : 0
      const tap = o.sit ? Math.max(0, Math.sin(o.t * 18 + s * 1.7)) * 0.04 : Math.sin(o.t * 4.4 + s) * 0.01
      B(sw + lean * 0.5, s * 0.38, 0.14, 0.14, b0 + 0.18 + tap, 0.2, cyDk)
    }
    // Tiny spark cubes fizzing off the hands when working.
    if (o.sit && !o.sleep) for (let i = 0; i < 2; i++) {
      const k = (o.t * 2.5 * fast + i * 0.5) % 1, s = i ? 1 : -1
      B(0.22 + k * 0.12, s * (0.5 + 0.1 * k), 0.05, 0.05, b0 + 0.3 + k * 0.22, 0.05, lime, 0.1)
    }
    // Face: eager eyes and brows, open grin with a tongue, blush.
    const fz = b0 + 0.59
    D('front', 0.3 + lean, fz, (g) => {
      const c2 = g.c, cx = g.fl(0), b = g.blink
      for (const s of [-1, 1]) {
        const ex = cx + s * 0.15
        if (o.sleep || b < 0.5) {
          c2.strokeStyle = ink; c2.lineWidth = 0.035; c2.lineCap = 'round'
          c2.beginPath(); c2.arc(ex, fz - 0.02, 0.06, 0.15 * Math.PI, 0.85 * Math.PI); c2.stroke()
        } else {
          c2.fillStyle = ink; c2.beginPath(); c2.ellipse(ex, fz, 0.055, 0.075, 0, 0, 7); c2.fill()
          c2.fillStyle = '#fff'; c2.beginPath(); c2.arc(ex - 0.02, fz + 0.03, 0.02, 0, 7); c2.fill()
        }
        if (!o.sleep) {
          c2.strokeStyle = ink; c2.lineWidth = 0.03; c2.lineCap = 'round'
          c2.beginPath(); c2.moveTo(ex - s * 0.07, fz + 0.12); c2.lineTo(ex + s * 0.08, fz + 0.18); c2.stroke()
        }
      }
      c2.fillStyle = '#3a0d1e'; c2.beginPath(); c2.moveTo(cx - 0.1, fz - 0.1); c2.arc(cx, fz - 0.1, 0.1, Math.PI, 2 * Math.PI); c2.closePath(); c2.fill()
      c2.fillStyle = '#ff7d9c'; c2.beginPath(); c2.ellipse(cx, fz - 0.16, 0.05, 0.025, 0, 0, 7); c2.fill()
      c2.fillStyle = 'rgba(255,120,160,0.6)'
      for (const s of [-1, 1]) { c2.beginPath(); c2.ellipse(cx + s * 0.26, fz - 0.05, 0.06, 0.035, 0, 0, 7); c2.fill() }
    })
    // Lime sneakers are the feet; the shared junction badge sits on the chest, beside the stripe.
    D('front', 0.27, b0 + 0.16, (g) => mascotBadge(g, g.fl(-0.18), b0 + 0.16, 0.07, lime))
    top = topB + 0.36
    shadow = 0.6
  } else {
    // Unknown model: friendly grey robot with a blinking antenna.
    const grey = '#9aa7b8', dk = '#5d6878'
    legs(2, 0, 0.18, 0.15, lg, dk, '#3c4552')
    B(0, 0, 0.58, 0.68, bz, 0.34, shade(grey, -0.12))
    B(0, 0, 0.72, 0.78, bz + 0.36, 0.4, grey)
    arms(0, 0.42, 0.15, 0.13, bz + 0.05, 0.25, dk)
    C(0, 0, bz + 0.76, 0.16, 0.025, dk)
    P(0, 0, bz + 0.96, (g) => {
      const on = (o.t % 1.6) < 0.8
      if (on) mascotGlow(g.c, g.x, g.y, 0.16 * g.s, '255,90,90', 0.5)
      mascotSphere(g.c, g.x, g.y, 0.06 * g.s, on ? '#ff5a5a' : '#9a3a3a')
    })
    visorEyes(0.36, bz + 0.58, '#0a1018', '#7ff0ff')
    top = bz + 1.02
  }
  return { parts, decals, top, shadow }
}

function drawMascot(c, ox, oy, scale, kind, opts) {
  const o = Object.assign({ x: 0, y: 0, z: 0, ax: 'y', sg: 1, sit: false, moving: false, t: 0, rate: 0, think: false, sinceFinish: null, prog: 0, sleep: false }, opts)
  const ph = o.t * 8
  o.bob = o.moving ? Math.abs(Math.sin(ph)) * 0.05 : 0
  const blink = o.sleep ? 0.12 : mascotBlink(o.t + o.x * 1.7 + o.y * 2.3)
  const S = mascotBuild(kind, o, ph)
  softShadow(c, ox, oy, o.x, o.y, S.shadow, scale, '#000000', 0.38)
  const items = S.parts.map((p) => {
    const [wx, wy] = mascotPos(o, p.u, p.v)
    return { p, wx, wy, k: wx + wy + p.z * 0.35 + p.k }
  }).sort((a, b) => a.k - b.k)
  // Screen directions (px per world unit / scale) of forward and +v.
  const fw = o.ax === 'x' ? [o.sg, 0] : [0, o.sg]
  const g = {
    c, s: scale, x: 0, y: 0, blink, front: o.sg > 0,
    fx: (fw[0] - fw[1]) * ISO_X, fy: (fw[0] + fw[1]) * ISO_Y,
    lx: ISO_X, ly: o.ax === 'x' ? -ISO_Y : ISO_Y,
  }
  for (const { p, wx, wy } of items) {
    if (p.t === 'c') { drawCylinder(c, ox, oy, wx, wy, p.z, p.z + p.h, p.r, scale, p.col); continue }
    if (p.t === 'p') {
      const sp = screenPt(ox, oy, wx, wy, p.z, scale)
      g.x = sp[0]; g.y = sp[1]
      c.save(); p.draw(g); c.restore()
      continue
    }
    const sx = o.ax === 'x' ? p.du : p.dv
    const sy = o.ax === 'x' ? p.dv : p.du
    drawIsoBoxSoft(c, ox, oy, wx - sx / 2, wy - sy / 2, p.z, sx, sy, p.h, scale, p.col, { top: 0.16, edgeAlpha: 0.22 })
  }
  for (const d of S.decals) {
    let plane, constant, cu = 0
    if (d.face === 'front' || d.face === 'back') {
      if ((d.face === 'front') !== (o.sg > 0)) continue
      plane = o.ax === 'x' ? 'x' : 'y'
      constant = (o.ax === 'x' ? o.x : o.y) + d.fu
    } else {
      // Visible side face (+x or +y world) at lateral distance fu.
      plane = o.ax === 'x' ? 'y' : 'x'
      constant = (o.ax === 'x' ? o.y : o.x) + d.fu
      const [wx, wy] = mascotPos(o, d.u, 0)
      cu = plane === 'y' ? wx : -wy
    }
    const origin = plane === 'y' ? iso(0, constant, 0, scale) : iso(constant, 0, 0, scale)
    const su = plane === 'y' ? [ISO_X * scale, ISO_Y * scale] : [ISO_X * scale, -ISO_Y * scale]
    const dir = o.ax === 'x' ? o.sg : -o.sg
    // Face-u of lateral v; +face-u is screen-right on both planes.
    const fl = (v) => (plane === 'y' ? o.x + v : v - o.y)
    c.save()
    c.transform(su[0], su[1], 0, -scale, ox + origin[0], oy + origin[1])
    d.draw({ c, cu, cz: d.z, dir, fl, blink })
    c.restore()
  }
  return { topZ: S.top }
}

// ---------------------------------------------------------------------------
// ZEN fork: animation layer. Per-agent FX state, particles (confetti, spawn
// burst, tool pops, z's, delegation envelopes), speech/emote bubbles, and the
// helpers the room uses (sky by clock). All events are derived from poll diffs
// of data we already fetch; nothing adds a request or a timer.
// ---------------------------------------------------------------------------
const FX = new Map()
const PARTICLES = []
const HEAD = new Map()
// One clock for the whole session: the page remounting must NOT restart tSec, or every agent
// born earlier (fade-in, walk timers) is stuck at alpha 0 until the new clock catches up.
const OFFICE_T0 = typeof performance !== 'undefined' ? performance.now() : 0
let FX_READY = false
let FX_LAST_T = 0
const FX_TOOL_TEXT = ['>_', '{ }', '</>']
const FX_CONFETTI = ['#ff5f6d', '#ffc371', '#7dffb0', '#6fd6ff', '#b58cff', '#fff27a']
const fxNow = () => Date.now() / 1000

function fxHour() {
  try {
    if (typeof window !== 'undefined' && window.__HOUR != null) return window.__HOUR
  } catch (e) { /* no window */ }
  const d = new Date()
  return d.getHours() + d.getMinutes() / 60
}

function fxConfetti(x, y, z, t0) {
  for (let i = 0; i < 30; i++) {
    const a = Math.random() * Math.PI * 2, sp = 0.6 + Math.random() * 1.4
    PARTICLES.push({ k: 'confetti', x, y, z, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp, vz: 2 + Math.random() * 2.2,
      col: FX_CONFETTI[i % FX_CONFETTI.length], rot: Math.random() * 6, t0, life: 1.9 })
  }
}
function fxBurst(x, y, z, t0, col) {
  for (let i = 0; i < 18; i++) {
    const a = (i / 18) * Math.PI * 2
    PARTICLES.push({ k: 'burst', x, y, z, vx: Math.cos(a), vy: Math.sin(a), col: col || '#bfe7ff', t0, life: 0.9 })
  }
}

function fxUpdate(entries, tSec, movers) {
  if (tSec + 0.5 < FX_LAST_T) {
    // Clock went backwards (should not happen now): re-base every timer instead of freezing agents.
    for (const f of FX.values()) { f.born = -1e9; f.finishedAt = -1e9; f.errAt = -1e9; f.nextZ = 0 }
    PARTICLES.length = 0
    for (const m of MOVERS.values()) { m.last = tSec; m.pauseUntil = 0; m.wanderAt = tSec + 12 + Math.random() * 30 }
  }
  const dt = Math.max(0, Math.min(0.1, tSec - FX_LAST_T))
  FX_LAST_T = tSec
  const now = fxNow()
  const seen = new Set()
  let mainPos = null
  for (const e of entries) {
    if (e.kind === 'agent' && e.main) { const mv = movers.get(e.profile); if (mv) mainPos = [mv.x, mv.y]; break }
  }
  for (const e of entries) {
    if (e.kind !== 'agent') continue
    const id = e.profile
    seen.add(id)
    const mv = movers.get(id)
    const px = mv ? mv.x : 0, py = mv ? mv.y : 0
    let f = FX.get(id)
    if (!f) {
      f = { born: FX_READY ? tSec : -1e9, tools: e.tool_calls | 0, tokens: e.tokens_total | 0, tokT: now, rate: 0,
        phase: 0, wasBusy: !!e.busy, finishedAt: -1e9, errAt: -1e9, nextZ: 0, err: false, sleep: false,
        think: false, prog: 0, sinceFinish: null }
      FX.set(id, f)
      if (FX_READY) {
        fxBurst(px, py, 0.9, tSec, '#d6ecff')
        if (mainPos && !e.main) {
          PARTICLES.push({ k: 'env', ax: mainPos[0], ay: mainPos[1], id, t0: tSec, life: 1.7 })
        }
      }
    }
    e.__fx = f
    const tc = e.tool_calls | 0
    if (tc > f.tools) {
      const n = Math.min(3, tc - f.tools)
      for (let i = 0; i < n; i++) PARTICLES.push({ k: 'pill', id, text: FX_TOOL_TEXT[(tc + i) % 3], fg: '#d6ecff', t0: tSec + i * 0.3, life: 1.4, dz: 0.9 })
    }
    f.tools = tc
    const tk = e.tokens_total | 0
    if (tk !== f.tokens) {
      const inst = Math.max(0, tk - f.tokens) / Math.max(1, now - f.tokT)
      f.rate = Math.max(f.rate, Math.min(1, inst / 120))
      f.tokens = tk
      f.tokT = now
    }
    f.rate *= Math.exp(-dt / 12)
    f.phase += dt * (1 + 2.4 * f.rate)
    if (f.wasBusy && !e.busy) {
      f.finishedAt = tSec
      fxConfetti(px, py, 1.1, tSec)
      PARTICLES.push({ k: 'pill', id, text: '✓', fg: '#7dffb0', t0: tSec + 0.1, life: 1.8, dz: 1.1 })
    }
    f.wasBusy = !!e.busy
    f.err = !!e.err && (now - (e.ended_at || now)) < 60
    if (f.err && f.errAt < 0) f.errAt = tSec
    const idleAge = e.idle_since != null ? now - e.idle_since : 0
    f.sleep = !e.busy && idleAge > 600
    if (f.sleep && tSec > f.nextZ) {
      PARTICLES.push({ k: 'z', x: px, y: py, t0: tSec, life: 2.4 })
      f.nextZ = tSec + 1.3
    }
    f.think = !!e.busy && e.last_activity_at != null && (now - e.last_activity_at) > 20
    f.prog = Math.min(1, (e.tokens_total || 0) / 250000)
    f.sinceFinish = (tSec - f.finishedAt) < 3 ? tSec - f.finishedAt : null
  }
  for (const id of Array.from(FX.keys())) if (!seen.has(id)) FX.delete(id)
  if (entries.length > 0) FX_READY = true
}

function fxAlpha(entry, tSec) {
  const f = entry.__fx
  return f ? Math.max(0, Math.min(1, (tSec - f.born) / 0.9)) : 1
}
function fxShake(entry, tSec) {
  const f = entry.__fx
  return f && f.err ? Math.sin(tSec * 45) * 2.2 : 0
}
function fxOpts(entry, tSec) {
  const f = entry.__fx
  if (!f) return { t: tSec }
  return { t: f.phase, rate: f.rate, think: f.think, sinceFinish: f.sinceFinish, prog: f.prog, sleep: f.sleep }
}
// Draw one mascot with spawn fade-in, error shake + red pulse, and remember its head position.
function fxMascot(c, ox, oy, scale, entry, tSec, o, labelUp) {
  const f = entry.__fx
  const a = fxAlpha(entry, tSec)
  const sh = fxShake(entry, tSec)
  c.save()
  c.globalAlpha *= a
  if (f && f.err) {
    const [gx, gy] = screenPt(ox, oy, o.x, o.y, 0.1, scale)
    const pr = 0.5 + 0.5 * Math.sin(tSec * 8)
    fillEllipse(c, gx, gy, scale * 0.9, scale * 0.45, 'rgba(255,60,60,' + (0.25 + 0.25 * pr) + ')')
  }
  c.translate(sh, 0)
  const mm = drawMascot(c, ox, oy, scale, mascotKind(entry.model), Object.assign({}, fxOpts(entry, tSec), o))
  c.restore()
  const [hx, hy] = screenPt(ox, oy, o.x, o.y, mm.topZ, scale)
  HEAD.set(entry.profile, [hx + sh, hy])
  return mm
}

function fxPill(c, text, x, y, fg, fontPx) {
  c.save()
  c.font = '700 ' + (fontPx || 10) + 'px system-ui, -apple-system, "Segoe UI", sans-serif'
  c.textAlign = 'center'
  drawNameBadge(c, text, x, y, { fontPx: fontPx || 10, textColor: fg, borderColor: 'rgba(255,255,255,0.18)',
    pillColor: 'rgba(8,10,14,0.88)', dotColor: null, noDodge: true })
  c.restore()
}

function fxDrawParticles(c, ox, oy, scale, tSec, movers) {
  for (let i = PARTICLES.length - 1; i >= 0; i--) {
    const p = PARTICLES[i]
    const age = tSec - p.t0
    if (age < 0) continue
    if (age > p.life) { PARTICLES.splice(i, 1); continue }
    const u = age / p.life
    if (p.k === 'confetti') {
      const z = p.z + p.vz * age - 3.2 * age * age
      if (z < 0.02) continue
      const [sx, sy] = screenPt(ox, oy, p.x + p.vx * age, p.y + p.vy * age, z, scale)
      c.save(); c.translate(sx, sy); c.rotate(p.rot + age * 7); c.globalAlpha = 1 - u * u
      c.fillStyle = p.col; c.fillRect(-2.5, -1.5, 5, 3); c.restore()
    } else if (p.k === 'burst') {
      const [sx, sy] = screenPt(ox, oy, p.x + p.vx * age * 1.3, p.y + p.vy * age * 1.3, p.z + age * 0.6, scale)
      c.save(); c.globalAlpha = 1 - u; c.fillStyle = p.col
      const sz = 4 * (1 - u) + 1
      c.fillRect(sx - sz / 2, sy - sz / 2, sz, sz); c.restore()
    } else if (p.k === 'pill') {
      const mv = movers.get(p.id)
      if (!mv) continue
      const h = HEAD.get(p.id)
      const [sx, sy0] = h || screenPt(ox, oy, mv.x, mv.y, 1.3, scale)
      c.save(); c.globalAlpha = u < 0.7 ? 1 : 1 - (u - 0.7) / 0.3
      fxPill(c, p.text, sx + 26, sy0 - 4 - u * 34, p.fg, 11)
      c.restore()
    } else if (p.k === 'z') {
      const [sx, sy] = screenPt(ox, oy, p.x + Math.sin(age * 2) * 0.12, p.y, 1.4 + u * 0.9, scale)
      c.save(); c.globalAlpha = 1 - u
      c.font = '700 ' + Math.round(9 + 8 * u) + 'px system-ui, sans-serif'
      c.fillStyle = '#bcd0ff'; c.textAlign = 'center'; c.fillText('z', sx + 14, sy); c.restore()
    } else if (p.k === 'env') {
      const mv = movers.get(p.id)
      if (!mv) continue
      const e = u < 0.5 ? 2 * u * u : 1 - Math.pow(-2 * u + 2, 2) / 2
      const x = p.ax + (mv.x - p.ax) * e, y = p.ay + (mv.y - p.ay) * e
      const [sx, sy] = screenPt(ox, oy, x, y, 1.0 + 1.5 * Math.sin(Math.PI * u), scale)
      c.save(); c.translate(sx, sy); c.rotate(Math.sin(u * 12) * 0.25)
      c.fillStyle = '#f4f1e8'; c.fillRect(-8, -5, 16, 10)
      c.strokeStyle = '#b9b2a0'; c.lineWidth = 1; c.strokeRect(-8, -5, 16, 10)
      c.beginPath(); c.moveTo(-8, -5); c.lineTo(0, 1); c.lineTo(8, -5); c.stroke()
      c.restore()
      if (u > 0.96 && !p.done) { p.done = true; fxBurst(mv.x, mv.y, 1.0, tSec, '#fff6c8') }
    }
  }
}

// Speech/emote bubbles over heads: error, visit verdicts, coffee chat, thinking.
function fxDrawEmotes(c, entries, movers, tSec) {
  const CHAT = ['...', 'ok', '??', ':)', 'hm']
  for (const e of entries) {
    if (e.kind !== 'agent') continue
    const h = HEAD.get(e.profile)
    const f = e.__fx
    if (!h || !f) continue
    const mv = movers.get(e.profile)
    let text = null, fg = '#1f2937', bg = '#f4f6fb'
    if (f.err) { text = '!'; fg = '#fff'; bg = '#e0314b' }
    else if (mv && mv.emote && tSec < mv.emote.until) {
      const k = mv.emote.kind
      if (k === 'thumb') { text = '+1'; fg = '#0b5d2a'; bg = '#b8f5cf' }
      else if (k === 'bang') { text = '!'; fg = '#fff'; bg = '#e0314b' }
      else if (k === 'chat') { text = CHAT[Math.floor(tSec * 0.9 + (e.profile.length % 3)) % CHAT.length] }
    } else if (f.think) {
      text = '.'.repeat(1 + (Math.floor(tSec * 2) % 3))
    }
    if (!text) continue
    // Beside the head, below the name pills, so the bubble never covers a label.
    const x = h[0] + 26, y = h[1] + 8 + Math.sin(tSec * 3) * 1.2
    c.save()
    c.font = '800 11px system-ui, sans-serif'
    const w = Math.max(18, c.measureText(text).width + 12)
    c.fillStyle = bg
    c.beginPath(); c.roundRect ? c.roundRect(x - w / 2, y - 9, w, 18, 8) : c.rect(x - w / 2, y - 9, w, 18); c.fill()
    c.beginPath(); c.moveTo(x - 9, y + 8); c.lineTo(x - 15, y + 15); c.lineTo(x - 3, y + 8); c.closePath(); c.fill()
    c.fillStyle = fg; c.textAlign = 'center'; c.textBaseline = 'middle'; c.fillText(text, x, y + 0.5)
    c.restore()
  }
}

// Sky for windows from the real clock: [top, bottom, nightFactor].
function fxSky(h) {
  const K = [[0, '#0a1030', '#121a40'], [5, '#0a1030', '#1c2350'], [6.5, '#ff9a6a', '#ffd7a0'], [8.5, '#6fb4ff', '#c4e4ff'],
    [17, '#6fb4ff', '#c4e4ff'], [18.8, '#ff7a59', '#ffc07a'], [20.5, '#2b2457', '#6a3f7a'], [22, '#0a1030', '#121a40'], [24, '#0a1030', '#121a40']]
  let i = 0
  while (i < K.length - 2 && h >= K[i + 1][0]) i++
  const a = K[i], b = K[i + 1], u = Math.max(0, Math.min(1, (h - a[0]) / (b[0] - a[0])))
  const mix = (x, y) => {
    const p = hexToRgb(x) || { r: 0, g: 0, b: 0 }, q = hexToRgb(y) || { r: 0, g: 0, b: 0 }
    return 'rgb(' + Math.round(p.r + (q.r - p.r) * u) + ',' + Math.round(p.g + (q.g - p.g) * u) + ',' + Math.round(p.b + (q.b - p.b) * u) + ')'
  }
  const night = h < 5.5 || h > 21.5 ? 1 : h < 7.5 ? 1 - (h - 5.5) / 2 : h > 19 ? (h - 19) / 2.5 : 0
  return [mix(a[1], b[1]), mix(a[2], b[2]), Math.max(0, Math.min(1, night))]
}

function drawWalker(c, ox, oy, scale, mv, entry, tSec, P, accent, lateLabels) {
  const pcolor = entryColor(entry, accent)
  const x = mv.x, y = mv.y
  const f = mv.face || [0, 1]
  const pr = [-f[1], f[0]]
  const moving = !mv.stand
  const ph = tSec * 7.5 + (x * 0.0)
  const sw = moving ? Math.sin(ph) : 0
  const bob = moving ? Math.abs(Math.sin(ph)) * 0.04 : 0
  const project = (p) => screenPt(ox, oy, p[0], p[1], p[2], scale)
  if (isMascot(entry)) {
    const ax = Math.abs(f[0]) >= Math.abs(f[1]) ? 'x' : 'y'
    const sg = (ax === 'x' ? f[0] : f[1]) >= 0 ? 1 : -1
    const hop = mv.hopT != null ? 0.45 * Math.abs(Math.sin(mv.hopT * Math.PI * 2)) : 0
    const mm = fxMascot(c, ox, oy, scale, entry, tSec,
      { x, y, z: hop, ax, sg, moving: !mv.stand })
    const [tx, ty] = screenPt(ox, oy, x, y, mm.topZ, scale)
    lateLabels.push(() => {
      c.save()
      c.globalAlpha = 1
      c.font = '10px system-ui, -apple-system, "Segoe UI", sans-serif'
      c.textAlign = 'center'
      drawNameBadge(c, profileName(entry), tx, ty - 8, {
        fontPx: 10, textColor: nameInk(pcolor, P), borderColor: P.pillBorder,
        pillColor: P.pillColor, dotColor: null,
      })
      drawAgentLines(c, entry, tx, ty - 22, 9, P, pcolor, true)
      c.textAlign = 'start'
      c.restore()
    })
    return
  }
  softShadow(c, ox, oy, x, y, 0.5, scale, P.shadowInk, 0.22)
  const legW = Math.max(1.5, 0.17 * scale)
  const armW = Math.max(1.4, 0.145 * scale)
  const sides = [-1, 1].map((side) => {
    const hx = x + pr[0] * 0.11 * side, hy = y + pr[1] * 0.11 * side
    const fz = moving ? Math.max(0, 0.16 * Math.sin(ph * 1 + (side > 0 ? 0 : Math.PI))) : 0
    const k = moving ? 0.3 * sw * side : 0
    const hip = [hx, hy, 0.62 + bob]
    const foot = [hx + f[0] * k, hy + f[1] * k, 0.04 + fz]
    const knee = [(hip[0] + foot[0]) / 2 + f[0] * 0.05, (hip[1] + foot[1]) / 2 + f[1] * 0.05, 0.34 + bob / 2]
    const sh = [x + pr[0] * 0.27 * side, y + pr[1] * 0.27 * side, 1.12 + bob]
    const ak = moving ? -0.24 * sw * side : 0
    const hand = [sh[0] + f[0] * ak, sh[1] + f[1] * ak, 0.7 + bob]
    return { hip, knee, foot, sh, hand, depth: hx + hy }
  }).sort((a, b) => a.depth - b.depth)
  const leg = (sd) => {
    const hip = project(sd.hip), knee = project(sd.knee), foot = project(sd.foot)
    drawLimb(c, hip, knee, legW, P.trouser)
    drawLimb(c, knee, foot, legW * 0.86, P.trouser)
    figurePoly(c, [[foot[0] - legW * .45, foot[1] - legW * .22], [foot[0] + legW * .65, foot[1] - legW * .15],
      [foot[0] + legW, foot[1] + legW * .40], [foot[0] - legW * .35, foot[1] + legW * .45]], P.shoe)
  }
  const arm = (sd) => {
    drawLimb(c, project(sd.sh), project(sd.hand), armW, shade(pcolor, -0.16))
    drawPalm(c, project(sd.hand), armW * 0.85, P.skin)
  }
  leg(sides[0]); arm(sides[0])
  leg(sides[1])
  drawFigureTorso(c, ox, oy, x, y, 0.56 + bob, 1.2 + bob, 0.26, scale, pcolor, P.trouser)
  drawFigureBand(c, ox, oy, x, y, 1.17 + bob, 1.28 + bob, 0.1, scale, P.skin)
  arm(sides[1])
  const headR = 0.27
  const [hx, hy] = screenPt(ox, oy, x, y, 1.28 + headR + bob, scale)
  const fs = [(f[0] - f[1]) * ISO_X, (f[0] + f[1]) * ISO_Y]
  drawHead(c, hx, hy, headR * scale, {
    skin: P.skin, skinShadow: P.skinShadow, hair: P.hair, hairLit: P.hairLit,
    facing: fs, blink: Math.sin(tSec * 1.4 + x) > 0.965 ? 0.14 : 1,
  })
  const labelY = hy - headR * scale - 6
  lateLabels.push(() => {
    c.save()
    c.globalAlpha = 1
    c.font = '10px system-ui, -apple-system, "Segoe UI", sans-serif'
    c.textAlign = 'center'
    drawNameBadge(c, profileName(entry), hx, labelY, {
      fontPx: 10, textColor: nameInk(pcolor, P), borderColor: P.pillBorder,
      pillColor: P.pillColor, dotColor: null,
    })
    drawAgentLines(c, entry, hx, labelY - 14, 9, P, pcolor, true)
    c.textAlign = 'start'
    c.restore()
  })
}

function drawFrame(canvas, c, entries, tSec, selectedIndex, view) {
  if (!Array.isArray(entries)) entries = []
  const P = buildPalette(canvas)
  LBL.length = 0
  const bg = P.bg
  const stroke = P.stroke
  const textSec = P.textSec
  const textTer = P.textTer
  const textQuat = P.textQuat
  const accent = P.accent

  const dpr = Math.max(1, Math.min(3, window.devicePixelRatio || 1))
  const cssW = canvas.clientWidth || 640
  const cssH = canvas.clientHeight || 400

  c.setTransform(1, 0, 0, 1, 0, 0)
  c.clearRect(0, 0, canvas.width, canvas.height)
  c.scale(dpr, dpr)

  // Background
  c.fillStyle = bg
  c.fillRect(0, 0, cssW, cssH)

  // Size the scene for THIS many desks, then fit it (and apply the user's zoom +
  // pan) into the canvas. frameTransform is pure so the wheel handler computes
  // the identical transform.
  const st = stationMap(entries)
  const L = sceneLayout(st.desks)
  L.st = st
  const T = frameTransform(
    cssW,
    cssH,
    L,
    view ? view.zoom : 1,
    view ? view.panX : 0,
    view ? view.panY : 0,
  )
  const ox = T.ox
  const oy = T.oy
  const scale = T.scale

  // One slab under the whole building, so corridors between zones are floor, not void.
  drawFloor(c, ox, oy, 0, 0, L.fullW, L.worldH, scale, { fill: P.floorLoungeFill, stroke })
  // Zone floors
  drawFloor(c, ox, oy, 0, 0, L.worldW, L.workH, scale, {
    fill: P.floorWorkFill,
    stroke,
  })
  drawFloor(c, ox, oy, 0, L.loungeY0, L.worldW, L.loungeDepth, scale, {
    fill: P.floorLoungeFill,
    stroke,
  })
  drawExecFloors(c, ox, oy, scale, L, P)

  // ZEN fork: live team stats feed the wall displays.
  const zstats = { working: 0, done: 0, tokens: 0, rate: 0, sleepers: 0, workColors: [], doneColors: [] }
  for (const e of entries) {
    if (e.kind === 'agent') {
      zstats.tokens += Number(e.tokens_total) || 0
      const fx = e.__fx
      if (fx) { zstats.rate += fx.rate; if (fx.sleep) zstats.sleepers++ }
      if (e.busy) { zstats.working++; zstats.workColors.push({ col: modelColor(e.model), age: fx ? tSec - fx.born : 99 }) }
      else { zstats.done++; zstats.doneColors.push({ col: modelColor(e.model), age: fx ? tSec - fx.finishedAt : 99 }) }
    } else if (e.busy) {
      zstats.working++
    }
  }
  drawDecorBack(c, ox, oy, scale, L, P, tSec, zstats)
  drawZoneLabels(c, ox, oy, scale, L, P, cssW, cssH)

  // Selection mat under the clicked desk (before the desks, so it is not on top).
  if (
    typeof selectedIndex === 'number' &&
    selectedIndex >= 0 &&
    selectedIndex < entries.length
  ) {
    drawSelection(c, ox, oy, scale, stationSlot(selectedIndex, L), accent)
  }

  const R = roomsLayout(L)
  // ZEN fork: movement. Lounge seats are assigned among everyone who INTENDS to
  // be in the lounge (incl. walkers heading there), so seats stay stable.
  // Executives idle in their office, so they never take a bed or sofa seat.
  const assign = assignIdle(entries.filter((e, i) => st[i].exec == null), R)
  const movers = updateMovers(entries, L, assign, tSec)
  const lateLabels = []
  HEAD.clear()
  fxUpdate(entries, tSec, movers)

  // Desks & at-desk avatars — painter's order, back to front.
  // Back to front: work floor desks, the exec band, the lounge, then the rooms
  // column (always nearer the viewer), so every wall hides what is behind it.
  const pal = { stroke, textSec, textTer, textQuat, accent, P }
  // Walkers are painted with the zone they are in (work / office k / lounge+hall /
  // rooms), so the walls in front of them hide them and the walls behind do not.
  const walk = { work: [], exec: [[], [], []], open: [], rooms: [] }
  entries.forEach((entry) => {
    const mv = movers.get(entry.profile)
    if (!mv || !mv.away) return
    const z = zoneAt(mv.x, mv.y, L)
    const w = { key: mv.x + mv.y, draw: () => drawWalker(c, ox, oy, scale, mv, entry, tSec, P, accent, lateLabels) }
    if (z.zone === 'exec') walk.exec[z.k].push(w)
    else if (z.zone === 'work' || z.zone === 'rooms') walk[z.zone].push(w)
    else walk.open.push(w)
  })
  const paintSorted = (list) => list.sort((a, b) => a.key - b.key).forEach((w) => w.draw())
  const desks = walk.work.slice()
  entries.forEach((entry, i) => {
    if (st[i].exec != null) return
    const mv = movers.get(entry.profile)
    const shown = mv && mv.away ? Object.assign({}, entry, { busy: false, __away: true }) : entry
    const slot = stationSlot(i, L)
    desks.push({ key: slot.x + slot.y + 1.65, draw: () => drawDeskAndAvatar(c, ox, oy, scale, slot, shown, i, tSec, pal) })
  })
  paintSorted(desks)
  drawExecBand(c, ox, oy, scale, L, P, tSec, entries, movers, pal, (k) => paintSorted(walk.exec[k]))

  // Lounge furniture (drawn behind lounge avatars because sofa is at higher y).
  drawLoungeDecor(c, ox, oy, scale, L.lounge, P, tSec, accent,
    (0.25 + 0.75 * fxSky(fxHour())[2]) * (zstats.working === 0 && zstats.sleepers > 0 ? 0.45 : 1))
  drawLounge(c, ox, oy, scale, stroke, textQuat, accent, tSec, P, L.lounge)
  drawLoungeExtras(c, ox, oy, scale, L, P, tSec)
  paintSorted(walk.open)
  drawWalls(c, ox, oy, scale, L, P)
  drawRoomsBack(c, ox, oy, scale, R, P, tSec)
  drawRoomsAgents(c, ox, oy, scale, R, P, tSec, accent, entries, assign, movers, lateLabels)
  paintSorted(walk.rooms)
  // Lounge avatars — only ONLINE-but-idle profiles relax here.
  // Offline profiles are NOT drawn in the lounge (they simply haven't shown
  // up); their desk sits empty with a dark screen instead.
  const lounged = entries
    .map((entry, i) => ({ entry, i }))
    .filter(({ entry }) => entry.online && !entry.busy && !(movers.get(entry.profile) || {}).away)
  lounged.forEach(({ entry, i }) => {
    const a = assign.map.get(entry.profile)
    if (!a || a.room !== 'ring') return
    const idx = a.ringIdx
    const slot = loungeSlot(idx, assign.ringTotal, L.lounge)
    drawLoungeAvatar(c, ox, oy, scale, slot, entry, i, tSec, idx,
      { stroke, textSec, textTer, accent, P, lateLabels })
  })
  for (const paint of lateLabels) paint()
  fxDrawParticles(c, ox, oy, scale, tSec, movers)
  fxDrawEmotes(c, entries, movers, tSec)

  // -------------------------------------------------------------------------
  // (Aggregate stats now render as DOM chips below the canvas — see
  // OfficeStats — not painted here, so the canvas stays a clean scene.)
  // -------------------------------------------------------------------------

  // Hand the transform back so a click can be hit-tested against exactly the
  // projection these pixels were drawn with (zoom + pan included).
  return { ox, oy, scale, zoom: T.zoom, layout: L }
}

// Draws a slim status strip at the very bottom of the canvas showing
// aggregate metrics across every profile: total active sessions, total
// tokens (compact), total cost (hidden if all zero), and total agents
// (display-only, comes from gateway state).
function drawStatusBar(c, cssW, cssH, barH, entries, palette) {
  const { stroke, textSec, textTer, accent } = palette
  const list = Array.isArray(entries) ? entries : []
  let online = 0
  let busy = 0
  let sessions = 0
  let tokens = 0
  let cost = 0
  let agents = 0
  for (const e of list) {
    if (!e || typeof e !== 'object') continue
    if (e.online) online++
    if (e.busy) busy++
    sessions += Number(e.active_sessions) || 0
    tokens += Number(e.tokens_total) || 0
    cost += Number(e.cost_total) || 0
    agents += Number(e.active_agents) || 0
  }

  const y0 = Math.max(0, cssH - barH)

  // Solid-ish backdrop so the bar reads clearly over the scene.
  c.save()
  c.fillStyle = 'rgba(0, 0, 0, 0.55)'
  c.fillRect(0, y0, cssW, barH)
  // Bright-ish top divider.
  c.strokeStyle = stroke
  c.lineWidth = 1
  c.beginPath()
  c.moveTo(0, y0 + 0.5)
  c.lineTo(cssW, y0 + 0.5)
  c.stroke()

  const cy = y0 + barH / 2
  const padX = 12
  const valFont = '600 12px system-ui, -apple-system, "Segoe UI", sans-serif'
  const labFont = '10px system-ui, -apple-system, "Segoe UI", sans-serif'

  // A metric = colored value + dim label, laid out left-to-right.
  c.textBaseline = 'middle'
  c.textAlign = 'left'
  let x = padX
  const metric = (value, label, valColor) => {
    c.font = valFont
    c.fillStyle = valColor || textSec
    c.fillText(value, x, cy)
    x += c.measureText(value).width + 4
    if (label) {
      c.font = labFont
      c.fillStyle = textTer
      c.fillText(label, x, cy)
      x += c.measureText(label).width
    }
    // separator
    x += 8
    c.font = labFont
    c.fillStyle = textTer
    c.fillText('·', x, cy)
    x += c.measureText('·').width + 8
  }

  // Left cluster: online / busy / sessions / tokens.
  metric(String(online), 'online', accent)
  metric(String(busy), 'busy', busy > 0 ? '#39ff88' : textTer)
  metric(String(sessions), 'active', textSec)
  // tokens is the last left metric — no trailing separator, so draw manually.
  c.font = valFont
  c.fillStyle = textSec
  c.fillText(formatCompact(tokens), x, cy)
  x += c.measureText(formatCompact(tokens)).width + 4
  c.font = labFont
  c.fillStyle = textTer
  c.fillText('tokens', x, cy)

  // Right cluster: cost (if any) + agents.
  c.textAlign = 'right'
  let rx = cssW - padX
  // agents
  c.font = labFont
  c.fillStyle = textTer
  c.fillText('agents', rx, cy)
  rx -= c.measureText('agents').width + 4
  c.font = valFont
  c.fillStyle = textSec
  c.fillText(String(agents), rx, cy)
  rx -= c.measureText(String(agents)).width + 12
  // cost (only if > 0)
  if (cost > 0) {
    c.font = labFont
    c.fillStyle = textTer
    c.fillText('·', rx, cy)
    rx -= c.measureText('·').width + 8
    c.font = valFont
    c.fillStyle = '#ffd479'
    c.fillText('$' + cost.toFixed(2), rx, cy)
  }

  c.restore()
}


// ---------------------------------------------------------------------------
// East wing — the office program, six rooms in one column, all opening onto
// the hall. Replaces the old bedroom / TV room / kitchen strip.
//   band 0  BOARDROOM    8-seat table, wall display, whiteboard
//   band 1  MEETING ROOM 4-seat table, display, whiteboard
//   band 2  BREAK ROOM   kitchenette run, 4-seat table, water cooler
//   band 3  COMMS        two racks, cable tray, status LEDs
//   band 4  STORAGE      shelving runs, archive boxes
//   band 5  RECEPTION    counter, logo wall, guest chairs, phone booth
// Furniture comes from one material set: oak tops, graphite frames, brass trim.
// Idle agents sit at the break-room table; everyone else takes the lounge ring.
// ---------------------------------------------------------------------------
const WING_NAMES = ['BOARDROOM', 'MEETING ROOM', 'BREAK ROOM', 'COMMS', 'STORAGE', 'RECEPTION']
const WING_N = WING_NAMES.length
const WING_Y1 = WING_N * ROOM_STEP
const WC = {
  oak: '#AF835B', graphite: '#414B59', brass: '#B89252',
  panel: '#182131', steel: '#C8CFD8',
}
function bandY(k) { return k * ROOM_STEP }
function bandMid(k) { return k * ROOM_STEP + ROOMS_DEPTH / 2 }

function roomsLayout(L) {
  const rw = ROOM_W, x0 = L.roomsX0, y0 = L.roomsY0
  const bands = WING_NAMES.map((name, k) => ({ name, k, y0: y0 + bandY(k), y1: y0 + bandY(k) + ROOMS_DEPTH }))
  // ---- boardroom ----
  const boardroom = { x: x0 + (rw - 4.6) / 2, y: bandY(0) + 1.05, w: 4.6, d: 1.4 }
  const chairs = []
  for (let i = 0; i < 3; i++) {
    chairs.push({ x: boardroom.x + 0.9 + i * 1.4, y: boardroom.y - 0.72, face: -1 })
    chairs.push({ x: boardroom.x + 0.9 + i * 1.4, y: boardroom.y + boardroom.d + 0.02, face: 1 })
  }
  // ---- meeting room ----
  const meeting = { x: x0 + (rw - 3.0) / 2, y: bandY(1) + 1.1, w: 3.0, d: 1.3 }
  const meetingChairs = [
    { x: meeting.x + 0.9, y: meeting.y - 0.68, face: -1 },
    { x: meeting.x + 2.1, y: meeting.y - 0.68, face: -1 },
    { x: meeting.x + 0.9, y: meeting.y + meeting.d + 0.02, face: 1 },
    { x: meeting.x + 2.1, y: meeting.y + meeting.d + 0.02, face: 1 },
  ]
  // ---- break room: fitted kitchenette on the east side, 4-seat table ----
  const kitchen = { x: x0 + rw - 3.0, y: bandY(2) + 0.3 }
  const table = { x: x0 + 0.9, y: bandY(2) + 1.0, w: 2.9, d: 1.2 }
  const seats = [
    { x: table.x + 0.7, y: table.y - 0.62 },
    { x: table.x + 2.2, y: table.y - 0.62 },
    { x: table.x + 0.7, y: table.y + table.d + 0.6 },
    { x: table.x + 2.2, y: table.y + table.d + 0.6 },
  ]
  // ---- reception ----
  const counter = { x: x0 + 0.6, y: bandY(5) + 1.0, w: 3.4, d: 1.0 }
  const booths = [{ x: x0 + rw - 2.1, y: bandY(5) + 0.5, w: 1.8, d: 1.8 }]
  return {
    rw, x0, y0, bands,
    boardroom, chairs,
    meeting, meetingChairs,
    kitchen, table, seats,
    counter, booths,
    coffee: { x: kitchen.x + 0.9, y: kitchen.y + 1.9 },
    print: { x: x0 + 0.6, y: bandY(4) + 0.6 },
    // Pools assignIdle knows about. No beds any more.
    beds: [],
  }
}

// Low band divider with a doorway. Full-height walls would hide the band behind
// them at this camera angle; 0.5 units reads as a partition and keeps the plan
// legible.
function drawBandDivider(c, ox, oy, scale, P, R, y) {
  const dark = P.mode !== 'light'
  const ink = dark ? '#1b2335' : '#c7cdd8'
  const cap = dark ? '#2b3346' : '#e6eaf0'
  const door = R.x0 + 1.9, half = 0.75, d = 0.16
  const runs = [[R.x0, door - half], [door + half, R.x0 + R.rw]]
  for (const [xa, xb] of runs) {
    if (xb - xa < 0.05) continue
    drawIsoBoxSoft(c, ox, oy, xa, y, 0, xb - xa, d, 0.5, scale, ink, { top: 0.12 })
    drawIsoBoxSoft(c, ox, oy, xa, y - 0.02, 0.5, xb - xa, d + 0.04, 0.05, scale, cap, { top: 0.2 })
  }
  // Brass jamb marks either side of the opening.
  for (const x of [door - half - 0.06, door + half - 0.02]) {
    drawIsoBoxSoft(c, ox, oy, x, y - 0.02, 0, 0.08, d + 0.04, 0.62, scale, WC.brass, { top: 0.16 })
  }
}

// A simple task chair: seat disc on a slim pillar, a low back, four feet.
function drawChair(c, ox, oy, scale, x, y, P, face) {
  const ink = P.mode === 'light' ? '#9aa1ab' : '#2b303a'
  const seat = P.mode === 'light' ? '#c3c8d0' : '#39414f'
  drawCylinder(c, ox, oy, x, y, 0, 0.06, 0.24, scale, ink)
  drawCylinder(c, ox, oy, x, y, 0.06, 0.42, 0.05, scale, ink)
  drawIsoDiscSoft(c, ox, oy, x, y, 0.44, 0.31, scale, seat, { top: 0.16 })
  // face = the side the BACK sits on, so the table never covers the seat back.
  const bz = face > 0 ? y + 0.30 : y - 0.38
  drawIsoBoxSoft(c, ox, oy, x - 0.26, bz, 0.42, 0.52, 0.09, 0.46, scale, seat, { top: 0.12 })
}

// Meeting table with a pedestal pair, trays, and chairs painted in the right
// order: far side first, so the top occludes them instead of the reverse.
function drawMeetingTable(c, ox, oy, scale, T, P, nPerSide, seatList) {
  const wood = P.mode === 'light' ? '#c9a876' : WC.oak
  const ink = P.mode === 'light' ? '#9aa1ab' : WC.graphite
  softShadow(c, ox, oy, T.x + T.w / 2, T.y + T.d / 2, T.d * 1.2, scale, P.shadowInk, 0.2)
  if (seatList) seatList.filter((s) => s.face < 0).forEach((s) => drawChair(c, ox, oy, scale, s.x, s.y, P, s.face))
  drawIsoBoxSoft(c, ox, oy, T.x + 0.45, T.y + T.d / 2 - 0.24, 0, 0.48, 0.48, 0.7, scale, ink, { top: 0.1 })
  drawIsoBoxSoft(c, ox, oy, T.x + T.w - 0.93, T.y + T.d / 2 - 0.24, 0, 0.48, 0.48, 0.7, scale, ink, { top: 0.1 })
  drawIsoBoxSoft(c, ox, oy, T.x, T.y, 0.7, T.w, T.d, 0.08, scale, wood, { top: 0.2 })
  for (let i = 0; i < nPerSide; i++) {
    for (const side of [-1, 1]) {
      const px = T.x + 0.55 + (nPerSide > 1 ? i * ((T.w - 1.1) / (nPerSide - 1)) : 0)
      const py = T.y + T.d / 2 + side * (T.d / 4)
      drawIsoBoxSoft(c, ox, oy, px - 0.17, py - 0.11, 0.78, 0.34, 0.22, 0.03, scale,
        P.mode === 'light' ? '#e7eaef' : '#1b2130', { top: 0.05 })
    }
  }
  if (seatList) seatList.filter((s) => s.face >= 0).forEach((s) => drawChair(c, ox, oy, scale, s.x, s.y, P, s.face || 1))
}

// Fitted kitchenette: tall fridge, base run under a continuous counter, sink
// and tap, coffee machine with a ready light, upper cabinets with a strip light.
function drawKitchenette(c, ox, oy, scale, K, P, tSec) {
  const dark = P.mode !== 'light'
  const wood = dark ? shade(WC.oak, -0.18) : '#c9a876'
  const top = dark ? '#8e97a6' : '#dfe4ea'
  softShadow(c, ox, oy, K.x + 0.5, K.y + 2.0, 1.6, scale, P.shadowInk, 0.18)
  drawIsoBoxSoft(c, ox, oy, K.x, K.y, 0, 0.85, 0.8, 2.0, scale, dark ? WC.steel : '#eef1f5', { top: 0.16 })
  drawIsoBoxSoft(c, ox, oy, K.x + 0.02, K.y + 0.76, 0.3, 0.6, 0.04, 0.9, scale, dark ? '#9aa3ae' : '#cfd6de', { top: 0.1 })
  drawIsoBoxSoft(c, ox, oy, K.x, K.y + 0.95, 0, 0.9, 2.55, 0.86, scale, wood, { top: 0.16 })
  drawIsoBoxSoft(c, ox, oy, K.x - 0.04, K.y + 0.9, 0.86, 0.98, 2.65, 0.08, scale, top, { top: 0.22 })
  drawIsoBoxSoft(c, ox, oy, K.x + 0.18, K.y + 1.45, 0.94, 0.52, 0.42, 0.02, scale, dark ? '#5b6472' : '#b9c1cb', { top: 0 })
  drawCylinder(c, ox, oy, K.x + 0.44, K.y + 1.67, 0.94, 1.24, 0.035, scale, '#c9d2dd')
  drawIsoBoxSoft(c, ox, oy, K.x + 0.44, K.y + 1.67, 1.2, 0.06, 0.22, 0.05, scale, '#c9d2dd', { top: 0.1 })
  drawIsoBoxSoft(c, ox, oy, K.x + 0.16, K.y + 2.5, 0.94, 0.56, 0.46, 0.6, scale, dark ? '#2b303a' : '#3d444f', { top: 0.14 })
  const [lx, ly] = screenPt(ox, oy, K.x + 0.72, K.y + 2.57, 1.36, scale)
  fillEllipse(c, lx, ly, scale * 0.05, scale * 0.05, Math.sin(tSec * 2) > -0.3 ? '#ff5f5f' : '#7a3a3a')
  drawIsoBoxSoft(c, ox, oy, K.x - 0.02, K.y + 0.95, 1.72, 0.42, 2.45, 0.62, scale, wood, { top: 0.14 })
  const [gx, gy] = screenPt(ox, oy, K.x + 0.2, K.y + 2.35, 1.7, scale)
  const gr = scale * 1.5
  const grad = c.createRadialGradient(gx, gy, 2, gx, gy, gr)
  grad.addColorStop(0, 'rgba(255,214,140,0.30)')
  grad.addColorStop(1, 'rgba(255,214,140,0)')
  c.save()
  c.globalCompositeOperation = 'lighter'
  fillEllipse(c, gx, gy, gr, gr * 0.8, grad)
  c.restore()
}

// Reception: counter with a raised front panel and brass toe strip, a logo wall
// behind it, two guest chairs. The front door of the building.
function drawReception(c, ox, oy, scale, R, P) {
  const dark = P.mode !== 'light'
  const wood = dark ? WC.oak : '#c9a876'
  const panel = dark ? '#243044' : '#dbe1e9'
  const C = R.counter
  softShadow(c, ox, oy, C.x + C.w / 2, C.y + C.d / 2, 2.4, scale, P.shadowInk, 0.2)
  drawIsoBoxSoft(c, ox, oy, C.x, C.y + C.d - 0.5, 0, C.w, 0.5, 1.12, scale, panel, { top: 0.18 })
  drawIsoBoxSoft(c, ox, oy, C.x, C.y, 0, C.w, C.d - 0.45, 0.76, scale, wood, { top: 0.16 })
  drawIsoBoxSoft(c, ox, oy, C.x - 0.05, C.y - 0.04, 0.76, C.w + 0.1, C.d - 0.38, 0.07, scale,
    dark ? '#8e97a6' : '#dfe4ea', { top: 0.24 })
  drawIsoBoxSoft(c, ox, oy, C.x, C.y + C.d - 0.04, 0, C.w, 0.06, 0.1, scale, WC.brass, { top: 0.2 })
  drawIsoBoxSoft(c, ox, oy, C.x + 1.3, C.y + 0.1, 0.83, 0.72, 0.07, 0.46, scale, dark ? '#2f353d' : '#c6cbd3', { top: 0.14 })
  for (const dx of [0.8, 2.5]) drawChair(c, ox, oy, scale, C.x + dx, C.y + C.d + 1.15, P, 1)
  // Logo wall on the band's north wall.
  const f = planeFn('n', bandY(5) + 0.12, C.x + 0.3, C.x + C.w - 0.3, 1.0, 2.0)
  planeQuad(c, ox, oy, scale, f, 0, 0, 1, 1, dark ? '#0d1220' : '#2b3446', WC.brass)
  planeText(c, ox, oy, scale, C.x + 0.4, bandY(5) + 0.12, 1.6, 'HERMES', 0.42, '#e4b74f')
  planeText(c, ox, oy, scale, C.x + 0.4, bandY(5) + 0.12, 1.26, 'AGENT OPERATIONS', 0.16, '#8fa0bb')
}

// Acoustic phone booth: lined shell, glazed front, standing shelf, occupancy dot.
function drawPhoneBooth(c, ox, oy, scale, B, P, tSec) {
  const dark = P.mode !== 'light'
  const shell = dark ? '#1d2536' : '#c7cdd8'
  const inner = dark ? '#131a27' : '#e6eaf0'
  softShadow(c, ox, oy, B.x + B.w / 2, B.y + B.d / 2, 1.1, scale, P.shadowInk, 0.2)
  drawIsoBoxSoft(c, ox, oy, B.x, B.y, 0, B.w, B.d, 0.12, scale, inner, { top: 0.1 })
  drawIsoBoxSoft(c, ox, oy, B.x, B.y, 0, B.w, 0.12, 2.1, scale, shell, { top: 0.12 })
  drawIsoBoxSoft(c, ox, oy, B.x + B.w - 0.12, B.y, 0, 0.12, B.d, 2.1, scale, shell, { top: 0.12 })
  drawIsoBoxSoft(c, ox, oy, B.x + 0.12, B.y, 0, B.w - 0.24, 0.1, 2.0, scale, inner, { top: 0.06 })
  drawIsoBoxSoft(c, ox, oy, B.x, B.y + B.d - 0.1, 0.1, B.w, 0.1, 1.6, scale, shell, { top: 0.12 })
  drawIsoBoxSoft(c, ox, oy, B.x, B.y, 2.1, B.w, B.d, 0.1, scale, shell, { top: 0.16 })
  drawIsoBoxSoft(c, ox, oy, B.x + 0.28, B.y + 0.55, 0.9, B.w - 0.6, 0.4, 0.06, scale,
    dark ? '#5a3f27' : '#c9a876', { top: 0.14 })
  const [dx, dy] = screenPt(ox, oy, B.x + B.w * 0.5, B.y + B.d + 0.02, 1.5, scale)
  fillEllipse(c, dx, dy, scale * 0.05, scale * 0.05, Math.sin(tSec * 1.6 + B.y) > 0 ? '#52e08a' : '#2c6a48')
}

// Comms: two racks on a raised floor tile with a cable tray overhead.
function drawComms(c, ox, oy, scale, R, P, tSec) {
  const y = bandY(3) + 0.9
  drawIsoBoxSoft(c, ox, oy, R.x0 + 0.8, y - 0.3, 0, 4.6, 2.2, 0.06, scale,
    P.mode === 'light' ? '#dfe4ea' : '#1e2635', { top: 0.08 })
  drawServerRack(c, ox, oy, scale, R.x0 + 1.1, y, tSec, 1, P)
  drawServerRack(c, ox, oy, scale, R.x0 + 3.3, y, tSec, 0, P)
  // Overhead cable tray, kept short of the divider so it never reads as
  // punching through the partition.
  drawIsoBoxSoft(c, ox, oy, R.x0 + 1.0, y + 0.2, 2.5, 3.0, 0.26, 0.1, scale, WC.graphite, { top: 0.14 })
  for (let i = 0; i < 4; i++) {
    drawIsoBoxSoft(c, ox, oy, R.x0 + 1.2 + i * 0.7, y + 0.24, 2.6, 0.16, 0.18, 0.06, scale,
      ['#739aff', '#52bd91', '#e4b74f'][i % 3], { top: 0.1 })
  }
}

// Storage: two shelving runs against the back wall plus grouped archive boxes.
function drawStorage(c, ox, oy, scale, R, P) {
  const y = bandY(4) + 0.35
  drawBookshelf(c, ox, oy, scale, R.x0 + 0.5, y, 3.0, P)
  drawBookshelf(c, ox, oy, scale, R.x0 + 4.0, y, 2.6, P)
  const bx = R.x0 + 1.6, by = bandY(4) + 2.4
  drawIsoBoxSoft(c, ox, oy, bx, by, 0, 2.4, 1.4, 0.7, scale, P.mode === 'light' ? '#c9a876' : '#5e452c', { top: 0.16 })
  for (let i = 0; i < 3; i++) {
    drawIsoBoxSoft(c, ox, oy, bx + 0.15 + i * 0.7, by + 0.2, 0.7, 0.55, 0.5, 0.42, scale,
      ['#b89252', '#8e97a6', '#a98a63'][i], { top: 0.18 })
  }
}

function drawRoomsBack(c, ox, oy, scale, R, P, tSec) {
  const dark = P.mode !== 'light'
  const tints = ['rgba(90,120,190,0.10)', 'rgba(90,120,190,0.07)', 'rgba(190,150,90,0.09)',
    'rgba(90,190,150,0.07)', 'rgba(150,120,255,0.07)', 'rgba(150,120,255,0.10)']
  // Back wall of the wing (the plates' north edge) so wall displays have a wall.
  drawIsoBoxSoft(c, ox, oy, R.x0, R.y0, 0, R.rw, 0.15, 2.6, scale,
    dark ? '#182131' : '#c7cdd8', { top: 0.1 })
  for (const b of R.bands) {
    drawFloor(c, ox, oy, R.x0, b.y0, R.rw, ROOMS_DEPTH, scale,
      { fill: dark ? tints[b.k % tints.length] : tints[b.k % tints.length].replace('0.1', '0.06'), stroke: P.stroke })
  }
  R.bands.forEach((b, k) => {
    const y = b.y0
    if (k === 0) {
      // ---- BOARDROOM ----
      drawMeetingTable(c, ox, oy, scale, R.boardroom, P, 3, R.chairs)
      const f = planeFn('n', y + 0.18, R.x0 + 0.4, R.x0 + 2.6, 1.05, 1.9)
      planeQuad(c, ox, oy, scale, f, 0, 0, 1, 1, '#0b0f17', dark ? '#3a4660' : '#9aa5b8')
      planeText(c, ox, oy, scale, R.x0 + 0.5, y + 0.18, 1.75, 'Q4 REVIEW', 0.17, '#7fd6ff')
      planeText(c, ox, oy, scale, R.x0 + 0.5, y + 0.18, 1.5, 'agenda - owners', 0.11, '#8fa0bb')
      const w = planeFn('n', y + 0.18, R.x0 + 3.0, R.x0 + 4.4, 1.05, 1.85)
      planeQuad(c, ox, oy, scale, w, 0, 0, 1, 1, dark ? '#e9edf5' : '#fbfcfe', dark ? '#8a93a3' : '#c2c8d3')
      for (let i = 0; i < 4; i++) {
        planeQuad(c, ox, oy, scale, w, 0.1, 0.78 - i * 0.19, 0.55 + (i % 2) * 0.3, 0.82 - i * 0.19, '#7f8a9c')
      }
      drawPlant(c, ox, oy, scale, R.x0 + R.rw - 0.55, y + 0.7, P, true)
    } else if (k === 1) {
      // ---- MEETING ROOM ----
      drawMeetingTable(c, ox, oy, scale, R.meeting, P, 2, R.meetingChairs)
      const f = planeFn('n', y + 0.18, R.x0 + 0.45, R.x0 + 2.35, 1.1, 1.9)
      planeQuad(c, ox, oy, scale, f, 0, 0, 1, 1, dark ? '#0d1220' : '#2b3446', WC.brass)
      planeText(c, ox, oy, scale, R.x0 + 0.55, y + 0.18, 1.66, 'STANDUP', 0.18, '#8fd0ff')
      planeQuad(c, ox, oy, scale, planeFn('n', y + 0.18, R.x0 + 2.8, R.x0 + 4.4, 1.05, 1.85),
        0, 0, 1, 1, dark ? '#e9edf5' : '#fbfcfe', dark ? '#8a93a3' : '#c2c8d3')
      drawPlant(c, ox, oy, scale, R.x0 + R.rw - 0.55, y + 0.75, P, false)
    } else if (k === 2) {
      // ---- BREAK ROOM ----
      drawKitchenette(c, ox, oy, scale, R.kitchen, P, tSec)
      drawMeetingTable(c, ox, oy, scale, R.table, P, 2,
        R.seats.map((s) => ({ x: s.x, y: s.y, face: s.y < R.table.y + R.table.d / 2 ? -1 : 1 })))
      drawWaterCooler(c, ox, oy, scale, R.x0 + 0.6, y + 3.6, P)
      drawPlant(c, ox, oy, scale, R.x0 + R.rw - 0.6, y + 3.9, P, false)
    } else if (k === 3) {
      // ---- COMMS ----
      drawComms(c, ox, oy, scale, R, P, tSec)
    } else if (k === 4) {
      // ---- STORAGE ----
      drawStorage(c, ox, oy, scale, R, P)
    } else {
      // ---- RECEPTION ----
      drawReception(c, ox, oy, scale, R, P)
      R.booths.forEach((b) => drawPhoneBooth(c, ox, oy, scale, b, P, tSec))
      drawPlant(c, ox, oy, scale, R.x0 + 0.5, y + 3.9, P, true)
    }
    // Divider between bands: a low glazed-height partition with a doorway, so
    // the contents of the next band are never hidden by a full-height wall.
    if (k < R.bands.length - 1) drawBandDivider(c, ox, oy, scale, P, R, b.y0 + ROOMS_DEPTH)
  })
}

// Idle agents with a break-room chair sit at the table; everyone else relaxes
// on the lounge ring. There are no beds or TV seats any more.
function drawRoomsAgents(c, ox, oy, scale, R, P, tSec, accent, entries, assign, movers, lateLabels) {
  R.seats.forEach((st, i) => {
    let who = null
    for (const e of entries) {
      const a = assign.map.get(e.profile)
      const mv = movers.get(e.profile)
      if (a && a.room === 'tv' && a.i === i && !(mv && mv.away)) { who = e; break }
    }
    if (!who) return
    const mm = fxMascot(c, ox, oy, scale, who, tSec, { x: st.x, y: st.y, z: 0.47, ax: 'y', sg: -1, sit: true, moving: false })
    roomLabel(c, ox, oy, scale, who, st.x, st.y, mm.topZ, P, accent, lateLabels)
  })
}

const ROOM_SEAT = new Map()
function assignIdle(entries, R) {
  const map = new Map(), ring = []
  const live = entries.filter((e) => e.online && !e.busy)
  const ids = new Set(live.map((e) => e.profile))
  for (const id of Array.from(ROOM_SEAT.keys())) if (!ids.has(id)) ROOM_SEAT.delete(id)
  // Beds are gone, so a sleeping agent takes a break-room chair like everyone
  // else instead of a pool that no longer has any slots.
  const kindOf = (e) => e.kind !== 'agent' || !R.seats.length ? 'ring' : 'tv'
  const pool = { tv: R.seats }
  const used = { tv: new Set() }
  for (const e of live) {
    const k = kindOf(e), cur = ROOM_SEAT.get(e.profile)
    if (cur && cur.room === k) used[k].add(cur.i)
    else ROOM_SEAT.delete(e.profile)
  }
  for (const e of live) {
    const k = kindOf(e)
    if (k === 'ring' || ROOM_SEAT.has(e.profile)) continue
    for (let i = 0; i < pool[k].length; i++) {
      if (!used[k].has(i)) { used[k].add(i); ROOM_SEAT.set(e.profile, { room: k, i }); break }
    }
  }
  for (const e of live) {
    const cur = ROOM_SEAT.get(e.profile)
    if (!cur) { map.set(e.profile, { room: 'ring', ringIdx: ring.length }); ring.push(e); continue }
    const p = pool[cur.room][cur.i]
    map.set(e.profile, { room: cur.room, i: cur.i, zone: 'rooms',
      x: p.x, y: p.y })
  }
  return { map, ringTotal: ring.length }
}

// ---------------------------------------------------------------------------
// ZEN fork: interior walls with door frames.
// ---------------------------------------------------------------------------
const WALL_IN_H = 1.5

function interiorWall(c, ox, oy, scale, P, x, y, w, d) {
  drawIsoBoxSoft(c, ox, oy, x, y, 0, w, d, WALL_IN_H, scale, P.mode !== 'light' ? '#1b2335' : '#c7cdd8', { top: 0.12 })
}
function doorFrame(c, ox, oy, scale, P, x, y, w, d) {
  const wood = P.mode !== 'light' ? '#b58a3c' : '#9b7430'
  drawIsoBoxSoft(c, ox, oy, x, y, 0, w, d, WALL_IN_H + 0.18, scale, wood, { top: 0.12 })
}
// Wall running along x at y; doors = x centres, h = half door width.
function wallRunX(c, ox, oy, scale, P, xa, xb, y, d, doors, h) {
  let cur = xa
  for (const dc of doors) {
    if (dc - h > cur) interiorWall(c, ox, oy, scale, P, cur, y, dc - h - cur, d)
    drawIsoBoxSoft(c, ox, oy, dc - h, y - 0.03, 0, 2 * h, d + 0.06, 0.03, scale, '#3a4258', { top: 0 })
    doorFrame(c, ox, oy, scale, P, dc - h - 0.07, y - 0.03, 0.14, d + 0.06)
    doorFrame(c, ox, oy, scale, P, dc + h - 0.07, y - 0.03, 0.14, d + 0.06)
    cur = dc + h
  }
  if (xb > cur) interiorWall(c, ox, oy, scale, P, cur, y, xb - cur, d)
}
// Wall running along y at x; doors = y centres.
function wallRunY(c, ox, oy, scale, P, x, ya, yb, d, doors, h) {
  let cur = ya
  for (const dc of doors) {
    if (dc - h > cur) interiorWall(c, ox, oy, scale, P, x, cur, d, dc - h - cur)
    drawIsoBoxSoft(c, ox, oy, x - 0.03, dc - h, 0, d + 0.06, 2 * h, 0.03, scale, '#3a4258', { top: 0 })
    doorFrame(c, ox, oy, scale, P, x - 0.03, dc - h - 0.07, d + 0.06, 0.14)
    doorFrame(c, ox, oy, scale, P, x - 0.03, dc + h - 0.07, d + 0.06, 0.14)
    cur = dc + h
  }
  if (yb > cur) interiorWall(c, ox, oy, scale, P, x, cur, d, yb - cur)
}
function drawWalls(c, ox, oy, scale, L, P) {
  // Building | rooms column, with one door per room. Drawn after the whole left
  // block and before the rooms, which are always nearer the viewer.
  wallRunY(c, ox, oy, scale, P, L.worldW + 0.15, 0, L.worldH, 0.2, ROOM_DOOR_Y, 0.9)
}
// Office carpets (role tint) and the hall floor.

function drawExecFloors(c, ox, oy, scale, L, P) {
  const y0 = L.execY + 0.2, d = EXEC_BAND - 0.2
  for (let k = 0; k < 3; k++) {
    const x0 = k === 0 ? 0 : k * L.execOW + 0.1
    drawFloor(c, ox, oy, x0, y0, (k + 1) * L.execOW - 0.1 - x0, d, scale, { fill: P.floorWorkFill, stroke: P.stroke })
    drawFloor(c, ox, oy, x0 + 0.25, y0 + 0.25, (k + 1) * L.execOW - 0.35 - x0, d - 0.5, scale,
      { fill: rgba(EXEC_TINTS[k], P.mode === 'light' ? 0.16 : 0.12), stroke: rgba(EXEC_TINTS[k], 0.35) })
  }
  drawFloor(c, ox, oy, L.hallX0 + 0.1, L.execY - 0.55, L.worldW - L.hallX0 - 0.1, EXEC_BAND + 1.3, scale,
    { fill: P.floorWorkFill, stroke: P.stroke })
}
// Three private offices: work-side wall with a door each, partitions, a desk
// with a computer, a plant, a desk nameplate and a role plaque on the front wall.

function drawExecBand(c, ox, oy, scale, L, P, tSec, entries, movers, pal, paintWalkers) {
  const y0 = L.execY, y1 = L.execY + EXEC_BAND, OW = L.execOW, xh = L.hallX0
  const dark = P.mode !== 'light'
  wallRunX(c, ox, oy, scale, P, 0, xh + 0.1, y0, 0.2, [0, 1, 2].map((k) => execDoorX(k, L)), 0.5)
  doorFrame(c, ox, oy, scale, P, xh + 0.03, y0 - 0.03, 0.14, 0.26)
  for (let k = 0; k < 3; k++) {
    const x0 = k * OW
    const i = L.st ? L.st.execOf[k] : -1
    const slot = execSlot(k, L)
    let entry
    if (i < 0) {
      entry = { kind: 'vacant', profile: 'vacant:' + k, display_name: '', online: false, busy: false, __vacant: true }
    } else {
      const e = entries[i], mv = movers.get(e.profile)
      entry = mv && mv.away ? Object.assign({}, e, { busy: false, __away: true })
        : e.busy ? e : Object.assign({}, e, { __seated: !!e.online })
    }
    drawDeskAndAvatar(c, ox, oy, scale, slot, entry, i < 0 ? 100 + k : i, tSec, pal)
    // Desk nameplate on the front edge, in the role colour.
    drawIsoBoxSoft(c, ox, oy, slot.x + 1.72, slot.y + 0.86, 0.75, 0.42, 0.12, 0.12, scale, EXEC_TINTS[k], { top: 0.25 })
    drawPlant(c, ox, oy, scale, x0 + OW - 0.45, y0 + 0.8, P, k !== 1)
    if (paintWalkers) paintWalkers(k)
    wallRunY(c, ox, oy, scale, P, x0 + OW - 0.1, y0 + 0.2, y1, 0.2, [], 0)
  }
  // Lounge-side wall carrying each office's plaque.
  wallRunX(c, ox, oy, scale, P, 0, xh + 0.1, y1, 0.2, [], 0)
  doorFrame(c, ox, oy, scale, P, xh + 0.03, y1 - 0.03, 0.14, 0.26)
  const fy = y1 + 0.2
  for (let k = 0; k < 3; k++) {
    const cx = k * OW + OW / 2 - (k === 0 ? 0.15 : 0)
    const t = EXEC_TITLES[k]
    const pw = Math.min(OW - 0.7, 0.9 + t.length * 0.22)
    const f = planeFn('n', fy, cx - pw / 2, cx + pw / 2, 0.42, 1.18)
    planeQuad(c, ox, oy, scale, f, 0, 0, 1, 1, dark ? '#0d1220' : '#2b3446', EXEC_TINTS[k])
    planeQuad(c, ox, oy, scale, f, 0, 0, 1, 0.08, EXEC_TINTS[k])
    planeText(c, ox, oy, scale, cx, fy, 0.66, t, 0.32, EXEC_TINTS[k], 'center')
  }
  // Hall: a water cooler against the office wall, clear of the walking line.
  drawWaterCooler(c, ox, oy, scale, xh + 0.45, y0 + 1.0, P)
  drawPlant(c, ox, oy, scale, xh + 0.45, y1 - 0.3, P, true)
}
// Zone names sit just OUTSIDE the open (wall-less) edges of the building, so
// they never collide with furniture; the work floor is signed on its back wall.

// Room labels live in SCREEN space, not in the mesh: they keep a fixed 10px size
// at any zoom, and when the canvas is small enough that two bands project onto
// nearly the same y they get pushed apart instead of overprinting each other.
function drawZoneLabels(c, ox, oy, scale, L, P, cssW, cssH) {
  c.save()
  // The label size tracks the canvas, so the wing stays readable when the page
  // is narrow instead of shrinking into a legend nobody can read.
  const fontPx = Math.max(10, Math.min(13, Math.round((cssH || 600) * 0.022)))
  c.font = '600 ' + fontPx + 'px system-ui, -apple-system, "Segoe UI", sans-serif'
  c.fillStyle = P.textTer
  const items = []
  const [lx, ly] = iso(L.worldW / 2, L.worldH, 0, scale)
  items.push({ text: 'LOUNGE', x: ox + lx, y: oy + ly + 16, align: 'center' })
  WING_NAMES.forEach((nm, k) => {
    const ya = k * ROOM_STEP, yb = ya + ROOMS_DEPTH
    const [rx, ry] = iso(L.fullW, (ya + yb) / 2, 0, scale)
    items.push({ text: nm, x: ox + rx + 10, y: oy + ry + 4, align: 'left' })
  })
  // Separate the wing labels: they are the ones that can collide when the
  // bands compress. LOUNGE sits on the far side and never overlaps them.
  const wing = items.slice(1)
  wing.sort((a, b) => a.y - b.y)
  for (let i = 1; i < wing.length; i++) {
    const min = wing[i - 1].y + fontPx + 3
    if (wing[i].y < min) wing[i].y = min
  }
  // Keep every label inside the canvas: a label clipped by the edge is worse
  // than one nudged a few pixels along the band it names.
  for (const it of items) {
    c.textAlign = it.align
    const half = c.measureText(it.text).width / 2
    const left = it.align === 'center' ? it.x - half : it.x
    const right = it.align === 'center' ? it.x + half : it.x + half * 2
    if (cssW && right > cssW - 8) it.x -= right - (cssW - 8)
    if (left < 8) it.x += 8 - left
    if (cssH) it.y = Math.max(fontPx + 2, Math.min(cssH - fontPx, it.y))
  }
  // Re-separate after the clamp, then paint.
  wing.sort((a, b) => a.y - b.y)
  for (let i = 1; i < wing.length; i++) {
    const min = wing[i - 1].y + fontPx + 3
    if (wing[i].y < min) wing[i].y = min
  }
  for (const it of items) {
    c.textAlign = it.align
    drawTextWithHalo(c, it.text, it.x, it.y)
  }
  c.restore()
}

function drawLoungeExtras(c, ox, oy, scale, L, P, tSec) {
  drawPlant(c, ox, oy, scale, 0.8, L.loungeY0 + L.loungeDepth / 2, P, true)
  drawPlant(c, ox, oy, scale, 0.8, L.worldH - 0.7, P, true)
  drawPlant(c, ox, oy, scale, L.worldW - 0.8, L.worldH - 0.7, P, false)
}



function roomLabel(c, ox, oy, scale, entry, x, y, topZ, P, accent, lateLabels) {
  const pcolor = entryColor(entry, accent)
  const [tx, ty] = screenPt(ox, oy, x, y, topZ, scale)
  lateLabels.push(() => {
    c.save()
    c.globalAlpha = 1
    c.font = '10px system-ui, -apple-system, "Segoe UI", sans-serif'
    c.textAlign = 'center'
    drawNameBadge(c, profileName(entry), tx, ty - 8, {
      fontPx: 10, textColor: nameInk(pcolor, P), borderColor: P.pillBorder, pillColor: P.pillColor, dotColor: null,
    })
    drawAgentLines(c, entry, tx, ty - 22, 9, P, pcolor, true)
    c.restore()
  })
}


function drawFloor(c, ox, oy, x, y, w, d, scale, style) {
  const [ax, ay] = iso(x, y, 0, scale)
  const [bx, by] = iso(x + w, y, 0, scale)
  const [cx, cy] = iso(x + w, y + d, 0, scale)
  const [dx, dy] = iso(x, y + d, 0, scale)
  c.beginPath()
  c.moveTo(ox + ax, oy + ay)
  c.lineTo(ox + bx, oy + by)
  c.lineTo(ox + cx, oy + cy)
  c.lineTo(ox + dx, oy + dy)
  c.closePath()
  c.fillStyle = style.fill
  c.fill()
  c.lineWidth = 1
  c.strokeStyle = style.stroke
  c.stroke()
}




// Lounge furniture footprint, in ONE place: drawLounge draws from these numbers
// and the test harness asserts on them (the group has to stay inside the zone
// and must not collide with the ring of stools).
function loungeLayout(lounge) {
  return {
    sx: lounge.x + 0.6,          // sofa
    sy: lounge.y + 3.55,         // 3.55 clears the stool ring's south slot
    sofaW: 3.2,
    sofaD: 1.0,
    tx: lounge.x + 1.1,          // coffee table
    ty: lounge.y + 0.9,
    tw: 2.0,
    td: 1.0,
  }
}

// World-space upholstery dimensions. Screen-top extrema at different x/y are
// NOT a height constraint: the far arm naturally projects above the near back.
function sofaDims() {
  const seatZ = 0.45
  const legH = 0.12
  return {
    armW: 0.28,
    legH,
    seatZ,
    backTop: seatZ + 0.57,   // normal back, not a screen-bbox-driven high wall
    armTop: seatZ + 0.25,
  }
}

// The sofa, in its own function so a diagnostic can draw each part in a distinct
// colour. The back stays on LARGE y, facing the coffee table at smaller y.
// Paint far (-x) arm, seat/seams, near (+y) back, then near (+x) arm.
// The rear upholstery is a single panel, not the inside cushion divisions.
function drawSofa(c, ox, oy, scale, P, LL, tint, phase) {
  const t = tint || {}
  const sofa = t.sofa || (P.mode === 'light' ? '#b9c2cf' : shade(P.accent, -0.4))
  const backInk = t.back || shade(sofa, -0.26)
  const armInk = t.arm || shade(sofa, -0.06)
  const legInk = t.leg || shade(sofa, -0.48)
  const seamInk = t.seam || shade(sofa, -0.52)
  const sx = LL.sx
  const sy = LL.sy
  const sofaW = LL.sofaW
  const sofaD = LL.sofaD
  const D = sofaDims()
  const armW = D.armW
  const legH = D.legH
  const seatZ = D.seatZ
  const backTop = LL.backTop != null ? LL.backTop : D.backTop
  const armTop = D.armTop
  const backY = sy + sofaD - 0.22
  const backX = sx + armW
  const backW = sofaW - armW * 2
  if (phase !== 'front') {
  softShadow(c, ox, oy, sx + sofaW / 2, sy + sofaD / 2, 1.95, scale,
    P.shadowInk || '#000000', 0.18)
  // Legs first, so the frame and arms paint over their tops.
  for (const fx of [0.24, sofaW - 0.24]) {
    for (const fy of [0.24, sofaD - 0.24]) {
      drawCylinder(c, ox, oy, sx + fx, sy + fy, 0, legH, 0.062, scale, legInk)
    }
  }
  // Far arm first: its rear end must disappear behind the back, not cover it.
  drawIsoBoxSoft(c, ox, oy, sx, sy, legH, armW, sofaD, armTop - legH, scale,
    t.farArm || armInk, { top: 0.16 })
  // Frame between the arms, lifted on the legs (no coincident arm surfaces).
  drawIsoBoxSoft(c, ox, oy, backX, sy, legH, backW, sofaD, seatZ - legH, scale, sofa,
    { top: 0.14 })
  // Seat divisions belong on the seat only, BEFORE the opaque backrest.
  c.save()
  c.strokeStyle = seamInk
  c.lineWidth = Math.max(1, scale * 0.013)
  const seg = (a, b) => {
    const [a0x, a0y] = iso(a[0], a[1], a[2], scale)
    const [a1x, a1y] = iso(b[0], b[1], b[2], scale)
    c.beginPath()
    c.moveTo(ox + a0x, oy + a0y)
    c.lineTo(ox + a1x, oy + a1y)
    c.stroke()
  }

  for (let i = 1; i < 3; i++) {
    const bx = backX + (backW * i) / 3
    seg([bx, sy, seatZ], [bx, backY, seatZ])
  }
  c.restore()
  }
  if (phase !== 'rear') {
  // Near back masks hidden seat lines and the far arm's rear corner.
  drawIsoBoxSoft(c, ox, oy, backX, backY, seatZ, backW, 0.22, backTop - seatZ, scale,
    backInk, { top: 0.08 })
  // Near arm is the only arm that overlaps the backrest's near end.
  drawIsoBoxSoft(c, ox, oy, sx + sofaW - armW, sy, legH, armW, sofaD, armTop - legH,
    scale, t.nearArm || armInk, { top: 0.16 })
  }
}

function drawLounge(c, ox, oy, scale, stroke, tint, accent, tSec, palette, lounge) {
  const P = palette || {}
  const isLight = P.mode === 'light'
  // Sofa fabric base: a muted blue-grey in dark, a soft light fabric in light.
  const sofa = isLight ? '#b9c2cf' : shade(accent, -0.4)
  // Coffee-table wood: deep walnut in dark, light oak in light.
  const wood = isLight ? '#c9a876' : '#6b4b2a'
  // Anchored to the lounge origin the scene layout computed, so the zone
  // follows the desk grid.
  // ---- Sofa ----
  // Geometry and comments live in drawSofa(); the footprint comes from
  // loungeLayout() so the tests can assert on the same numbers.
  drawSofa(c, ox, oy, scale, P, loungeLayout(lounge))
  // ---- Coffee table: long enough that three cups fit with a margin ----------
  const { tx, ty, tw, td } = loungeLayout(lounge)
  const legIn = 0.14
  const legs = [
    [legIn, legIn], [tw - legIn, legIn],
    [legIn, td - legIn], [tw - legIn, td - legIn],
  ]
  legs.sort((a, b) => (a[0] + a[1]) - (b[0] + b[1]))
  for (let i = 0; i < legs.length; i++) {
    drawCylinder(c, ox, oy, tx + legs[i][0], ty + legs[i][1], 0, 0.34, 0.05, scale, wood)
  }
  const tableZ = 0.34
  const topH = 0.09
  drawIsoBoxSoft(c, ox, oy, tx, ty, tableZ, tw, td, topH, scale, wood, { top: 0.18 })

  // Teacups — 🍵 emoji, evenly spaced across the top with a margin each side and
  // centred in depth so they stand ON the table rather than over its edges.
  c.save()
  c.textAlign = 'center'
  c.textBaseline = 'alphabetic'
  const cupPx = Math.max(9, Math.round(scale * 0.30))
  c.font = cupPx + 'px system-ui, "Apple Color Emoji", "Segoe UI Emoji", sans-serif'
  for (let i = 0; i < 3; i++) {
    const cxw = tx + tw * (i + 1) / 4
    const cyw = ty + td * 0.5
    // Tableware is stationary; only the separate hand-held cup is animated.
    const [px, py] = iso(cxw, cyw, tableZ + topH, scale)
    c.fillText('🍵', ox + px, oy + py)
  }
  c.textAlign = 'start'
  c.textBaseline = 'alphabetic'
  c.restore()
}

// Pure world-space layout of ONE workstation: desk fixtures, chair and the
// sitter's shoulders/hands. Extracted so the drawing code and the tests share
// the SAME numbers — "the hands must clear the torso" is geometry, not taste,
// and eyeballing it got it wrong twice.
function deskLayout(slot) {
  // NOTE: the sitter deliberately sits at the desk's west end while the monitor
  // and keyboard are centred a little further east. That offset is what makes the
  // hands reach forward past the body. Centring everything on the sitter instead
  // made the typing read worse — do NOT re-align these without comparing the
  // render before and after.
  const chairX = slot.x + 0.15
  const chairY = slot.y + 0.72
  const cx = chairX + 0.45
  const cy = chairY + 0.45
  const seatZ = 0.50           // hips on the cushion (its top sits at 0.48)
  const torsoH = 0.62
  const topZ = seatZ + torsoH
  const torsoR = 0.29
  // Seen from behind there is no need to show neck skin: the head sits IN the
  // collar, and a skin cylinder that size read as a third blob next to the two
  // hands. The neck stays, but it is narrow and almost entirely covered.
  const neckR = 0.10
  const neckTopZ = topZ + 0.10
  const collarR = 0.19
  const collarTopZ = topZ + 0.065
  const headR = 0.29
  const headCz = topZ + 0.05 + headR // the head's lowest point is topZ + 0.05
  const kbX = slot.x + 0.65
  const kbY = slot.y + 0.70
  const kbW = 0.80
  const kbD = 0.30
  const handZ = 0.82
  const handY = kbY + kbD * 0.5
  return {
    chairX, chairY, cx, cy, seatZ, torsoH, topZ, torsoR,
    neckR, neckTopZ, collarR, collarTopZ, headR, headCz,
    kbX, kbY, kbW, kbD, handZ, handY,
    monX: slot.x + 0.62,
    monY: slot.y + 0.14,
    panW: 0.92, panD: 0.07, panH: 0.60, panZ: 0.86,
    mugX: slot.x + 1.86,
    mugY: slot.y + 0.52,
    shoulderZ: topZ - 0.10,
    // Every SHOULDER lands inside the torso's silhouette and every HAND well
    // outside it. drawDeskAndAvatar paints both arms BEFORE the torso, so the
    // body occludes the top of each arm while both hands stay visible on the
    // keys — that ordering is the layering fix.
    shoulders: [
      [cx - 0.26, cy - 0.04, topZ - 0.10],
      [cx + 0.26, cy - 0.04, topZ - 0.10],
    ],
    hands: [
      [kbX + 0.20, handY, handZ],
      [kbX + kbW - 0.20, handY, handZ],
    ],
  }
}

// Stable identity phase: reordering profiles does not synchronise their gestures.
function posePhase(profile) {
  let h = 0
  for (const ch of String(profile || '')) h = (h * 31 + ch.charCodeAt(0)) >>> 0
  return (h % 1009) / 1009
}
function deskPose(slot, profile, tSec) {
  const S = deskLayout(slot)
  const phase = posePhase(profile) * Math.PI * 2
  const breath = 0.006 * Math.sin(tSec * 1.35 + phase)
  const hands = S.hands.map((h, a) => [h[0] + 0.006 * Math.sin(tSec * 3 + phase + a),
    h[1], 0.817 + 0.007 * (0.5 + 0.5 * Math.sin(tSec * 7 + phase + a * 2.3))])
  const shoulders = S.shoulders.map(p => [p[0], p[1], p[2] + breath])
  const elbows = shoulders.map((p, a) => [p[0] * 0.45 + hands[a][0] * 0.55,
    p[1] * 0.48 + hands[a][1] * 0.52 + 0.035, 0.86 + breath * 0.5])
  return {S, breath, hands, shoulders, elbows, head: [S.cx, S.cy, S.headCz + breath]}
}
// Two-bone geometry: the pole is a direction, projected perpendicular to the
// shoulder/wrist axis. Fixed lengths and an outward pole keep the elbow on one
// continuous branch (including the sip hold), rather than stretching a sleeve.
function armElbow(shoulder, hand, upper, lower, pole) {
  const delta = hand.map((v,i) => v-shoulder[i])
  const distance = Math.hypot(...delta)
  const axis = delta.map(v => v/distance)
  const dot = pole.reduce((s,v,i) => s+v*axis[i],0)
  const normal = pole.map((v,i) => v-dot*axis[i])
  const norm = Math.hypot(...normal)
  const along = (upper*upper-lower*lower+distance*distance)/(2*distance)
  const height = Math.sqrt(Math.max(0,upper*upper-along*along))
  return shoulder.map((v,i) => v+axis[i]*along+normal[i]/norm*height)
}
// Smooth rest -> lift -> sip hold -> lower -> rest; hips and feet never bob.
function loungePose(slot, profile, tSec) {
  const phase = ((tSec / 12 + posePhase(profile)) % 1 + 1) % 1
  const smooth = v => { v = Math.max(0, Math.min(1, v)); return v * v * (3 - 2 * v) }
  const lift = phase < 0.25 ? 0 : phase < 0.48 ? smooth((phase - 0.25) / 0.23)
    : phase < 0.64 ? 1 : phase < 0.88 ? 1 - smooth((phase - 0.64) / 0.24) : 0
  const stage = phase < 0.25 || phase >= 0.88 ? 'rest' : phase < 0.48 ? 'lift' : phase < 0.64 ? 'sip' : 'lower'
  const breath = 0.004 * Math.sin(tSec * 1.1 + posePhase(profile) * 6.28)
  const topZ = 1.06 + breath
  const head = [slot.x, slot.y, topZ + 0.37]
  const mix = (a,b) => a + (b-a)*lift
  const cup = [slot.x + mix(0.37, 0.12), slot.y + mix(0.12, 0.10), mix(0.68, head[2] - 0.206)]
  const hand = [cup[0] + 0.08, cup[1] - 0.015, cup[2] + 0.015]
  const shoulders = [[slot.x-0.24,slot.y,topZ-0.09],[slot.x+0.24,slot.y,topZ-0.09]]
  const lapHand = [slot.x-0.16,slot.y+0.17,0.39]
  const elbows = [armElbow(shoulders[0],lapHand,0.33,0.30,[-1,0.35,0]),
    armElbow(shoulders[1],hand,0.32,0.32,[1,0,0])]
  return {phase, lift, stage, topZ, seatZ: 0.46, head, headR: 0.26, cup, hand,
    shoulders, elbows, lapHand,
    legs: [-1,1].map(a => ({hip:[slot.x+a*0.14,slot.y,0.49],
      knee:[slot.x+a*0.20,slot.y+0.18,0.26],foot:[slot.x+a*0.23,slot.y+0.21,0.05]}))}
}
// Explicit shoulder/elbow/wrist segments, with a rounded joint at the elbow.
function drawPoseArm(c, project, shoulder, elbow, hand, width, cloth, skin) {
  const a=project(shoulder), b=project(elbow), d=project(hand)
  drawLimb(c,a,b,width,cloth)
  drawLimb(c,b,d,width*0.86,cloth)
  drawPalm(c,d,width,skin)
}

function drawDeskAndAvatar(c, ox, oy, scale, slot, entry, index, tSec, palette) {
  const { stroke, textSec, textTer, textQuat, accent, P } = palette
  const online = !!entry.online
  const busy = !!entry.busy
  const alpha = online || entry.__vacant ? 1 : 0.45
  const pcolor = entryColor(entry, accent)
  const S = deskLayout(slot)

  c.save()
  c.globalAlpha = alpha

  // ---- Desk ----------------------------------------------------------------
  // Grounding shadow, then a soft-shaded top so the wood catches the light
  // along its back edge instead of reading as a wireframe box.
  softShadow(c, ox, oy, slot.x + DESK_W / 2, slot.y + DESK_D / 2, 1.05, scale,
    P.shadowInk, 0.20)
  drawIsoBoxSoft(c, ox, oy, slot.x, slot.y, 0, DESK_W, DESK_D, 0.75, scale, P.deskWood)

  // ---- Monitor: plinth + neck + bezel panel, and the light it throws ------
  const monX = S.monX
  const monY = S.monY
  const panW = S.panW
  const panD = S.panD
  const panH = S.panH
  const panZ = S.panZ
  const monCX = monX + panW * 0.5
  const monCY = monY + panD * 0.5
  drawIsoDiscSoft(c, ox, oy, monCX, monCY, 0.77, 0.15, scale, P.monitorShell, { top: 0.10 })
  drawCylinder(c, ox, oy, monCX, monCY, 0.75, panZ + 0.02, 0.045, scale, P.monitorShell)
  // The halo the panel throws is drawn BEFORE the panel, so it spills around it
  // rather than washing over the screen. Additive, tinted by the running state.
  if (online) {
    const glowInk = busy ? P.screenGreenBusy : P.screenGreenIdle
    const rgb = hexToRgb(glowInk) || { r: 140, g: 230, b: 170 }
    const [gx, gy] = screenPt(ox, oy, monCX, monCY, panZ + panH * 0.5, scale)
    const gr = Math.max(6, panW * 0.5 * scale * 2.0)
    const gg = c.createRadialGradient(gx, gy, gr * 0.10, gx, gy, gr)
    const gk = 0.7 + 1.1 * ((entry.__fx && entry.__fx.rate) || 0)
    gg.addColorStop(0, 'rgba(' + rgb.r + ',' + rgb.g + ',' + rgb.b + ', ' + Math.min(0.6, 0.16 * gk) + ')')
    gg.addColorStop(0.5, 'rgba(' + rgb.r + ',' + rgb.g + ',' + rgb.b + ', ' + Math.min(0.3, 0.06 * gk) + ')')
    gg.addColorStop(1, 'rgba(' + rgb.r + ',' + rgb.g + ',' + rgb.b + ', 0)')
    c.save()
    c.globalCompositeOperation = 'lighter'
    fillEllipse(c, gx, gy, gr, gr, gg)
    c.restore()
  }
  drawIsoBoxSoft(c, ox, oy, monX, monY, panZ, panW, panD, panH, scale,
    P.monitorShell, { top: 0.16 })

  // The screen itself: the panel's FRONT face (+y side), inset for the bezel.
  // (u, v) ∈ [0,1]² maps onto that inset parallelogram, so the fake code lines
  // land on the glass rather than over the frame.
  const bezU0 = 0.055
  const bezU1 = 0.945
  const bezV0 = 0.07
  const bezV1 = 0.93
  const sp = (u, v) => screenPt(
    ox, oy,
    monX + (bezU0 + u * (bezU1 - bezU0)) * panW,
    monY + panD,
    panZ + (bezV0 + v * (bezV1 - bezV0)) * panH,
    scale,
  )
  {
    const p00 = sp(0, 0)
    const p10 = sp(1, 0)
    const p11 = sp(1, 1)
    const p01 = sp(0, 1)
    // Cool-grey glass either way: brightness alone signals on/off, so the
    // screen never clashes with the profile-colored person in front of it.
    const sg = c.createLinearGradient(p01[0], p01[1], p11[0], p11[1])
    sg.addColorStop(0, online ? P.screenOnGlow : P.screenOffGlow)
    sg.addColorStop(1, online ? P.screenOnBase : P.screenOff)
    c.beginPath()
    c.moveTo(p00[0], p00[1])
    c.lineTo(p10[0], p10[1])
    c.lineTo(p11[0], p11[1])
    c.lineTo(p01[0], p01[1])
    c.closePath()
    c.fillStyle = sg
    c.fill()
  }

  // Screen CONTENT when online: fake code/UI lines so a running station looks
  // alive. Terminal-green regardless of the profile hue.
  if (online) {
    c.save()
    const screenText = busy ? P.screenGreenBusy : P.screenGreenIdle
    // Title bar across the top.
    c.strokeStyle = screenText
    c.lineWidth = 2
    const [tx0, ty0] = sp(0.10, 0.86)
    const [tx1, ty1] = sp(0.58, 0.86)
    c.beginPath(); c.moveTo(tx0, ty0); c.lineTo(tx1, ty1); c.stroke()
    // Code lines: a few left-aligned rows of varying width, brighter when busy.
    c.lineWidth = busy ? 1.6 : 1.2
    const rows = [
      [0.10, 0.68, 0.58],
      [0.18, 0.56, 0.66],
      [0.18, 0.44, 0.44],
      [0.10, 0.32, 0.62],
      [0.26, 0.20, 0.36],
    ]
    for (let i = 0; i < rows.length; i++) {
      const [uStart, v, uLen] = rows[i]
      c.strokeStyle = screenText
      const [ax2, ay2] = sp(uStart, v)
      const [bx2, by2] = sp(uStart + uLen, v)
      c.beginPath(); c.moveTo(ax2, ay2); c.lineTo(bx2, by2); c.stroke()
    }
    // Busy: a blinking cursor block at the end of an active line.
    if (busy) {
      const blink = (Math.sin(tSec * 4 + index) + 1) / 2
      c.globalAlpha = 0.35 + 0.55 * blink
      c.fillStyle = screenText
      const [cxp, cyp] = sp(0.60, 0.68)
      const [cxp2] = sp(0.64, 0.68)
      const cw = Math.abs(cxp2 - cxp) || 3
      c.fillRect(cxp, cyp - 3, cw, 6)
    }
    c.restore()
  }

  // ---- Keyboard + mouse: what the hands are actually on -------------------
  // Without these the hands hovered over a bare desktop and the arms had to
  // reach to the monitor to land anywhere. The keyboard sits at the FRONT of
  // the desk, close to the sitter, so the arms fall forward-and-down.
  const kbX = S.kbX
  const kbY = S.kbY
  const kbW = S.kbW
  const kbD = S.kbD
  drawIsoBoxSoft(c, ox, oy, kbX, kbY, 0.75, kbW, kbD, 0.045, scale,
    P.keyboard, { top: 0.06, edgeAlpha: 0.10 })
  drawIsoDiscSoft(c, ox, oy, kbX + kbW + 0.13, kbY + kbD * 0.5, 0.795, 0.065,
    scale, P.keyboard, { top: 0.16 })

  // A mug on the free right-hand end of the desk, so the surface is not bare.
  const mugX = S.mugX
  const mugY = S.mugY
  drawCylinder(c, ox, oy, mugX, mugY, 0.75, 0.90, 0.10, scale, P.chairBackTop)
  drawIsoDiscSoft(c, ox, oy, mugX, mugY, 0.905, 0.075, scale, P.hair, { top: 0.10 })

  // ---- Chair: plinth + gas post + cushion (the backrest paints later) -----
  // The sitter sits at the LEFT end of the desk, not on the centre line: in this
  // projection "forward" (-y) also moves a point up-and-right on screen, so a
  // centred sitter leaves their hands inside their own torso silhouette (they
  // read as sitting on their lap). Clearance is a property of (x - y): a hand
  // shows outside the torso only when its (x - y) exceeds the torso's by ~0.41.
  const chairX = S.chairX
  const chairY = S.chairY
  const chairCX = S.cx
  const chairCY = S.cy
  drawIsoDiscSoft(c, ox, oy, chairCX, chairCY, 0.02, 0.30, scale, P.chairBase, { top: 0.08 })
  drawCylinder(c, ox, oy, chairCX, chairCY, 0.02, 0.34, 0.055, scale, P.chairPost)
  drawCylinder(c, ox, oy, chairCX, chairCY, 0.34, 0.48, 0.33, scale, P.chairTop)
  // Chair BACK is drawn later (after the sitter) so it correctly occludes their
  // lower back — in iso painter's order the backrest sits at the highest +y and
  // must paint last.
  // A block mascot is shorter than a person: a full backrest hid most of it, so
  // mascot sitters get a low lumbar back that keeps the character in view.
  const drawChairBack = (low) => {
    drawIsoBoxSoft(c, ox, oy, chairX + 0.02, chairY + 0.72, 0.46, 0.86, 0.16, low ? 0.22 : 0.62,
      scale, P.chairBackTop, { top: 0.14 })
  }

  // At-desk avatar when busy, or an executive idling at its own office desk.
  if (busy || entry.__seated) {
    let hx, hy, headR
    const mascotSeat = isMascot(entry)
    const pose = deskPose(slot, entry.profile, tSec)
    const typing = pose.breath
    const cxw = S.cx // sitter centre (world)
    const cyw = S.cy
    const seatZ = S.seatZ + typing
    const topZ = S.topZ + typing

    // The sitter is a shaded FIGURE: a grounding shadow, a gradient-cylinder
    // torso (the CLOTHES carry the profile color = identity, while skin/hair stay
    // neutral), a NARROW neck so the head is not a ball glued to the shoulders,
    // two arms reaching down-forward onto the keyboard, and a sphere head.
    // The arms are painted BEFORE the torso, and that ordering is the whole fix:
    // each shoulder sits INSIDE the torso's silhouette while each hand is well
    // OUTSIDE it, so the body occludes the top of every arm and both hands stay
    // visible on the keys. Painting the arms LAST instead lays the near hand ON
    // TOP of the body (the layering bug) — only the draw order matters here.
    const armW = Math.max(1.5, 0.15 * scale)
    const armBase = shade(pcolor, -0.20)
    const project = p => screenPt(ox,oy,...p,scale)
    if (mascotSeat) {
      // Logo character at the desk: facing the monitor (-y), bobbing as it works.
      const mm = fxMascot(c, ox, oy, scale, entry, tSec,
        { x: cxw, y: cyw, z: 0.48 + typing * 0.5, ax: 'y', sg: -1, sit: true, moving: false })
      headR = 0.25 * scale
      hy = screenPt(ox, oy, cxw, cyw, mm.topZ, scale)[1] + headR
      hx = screenPt(ox, oy, cxw, cyw, mm.topZ, scale)[0]
    } else {
    softShadow(c, ox, oy, cxw, cyw, 0.72, scale, P.shadowInk, 0.30)
    // Both arms remain behind the torso, preserving the approved handedness.
    for (let a=0;a<2;a++) drawPoseArm(c,project,pose.shoulders[a],pose.elbows[a],
      pose.hands[a],armW,armBase,P.skin)

    drawFigureTorso(c,ox,oy,cxw,cyw,seatZ,topZ,S.torsoR,scale,pcolor,P.trouser)
    // Only a small outer sleeve cap crosses the torso silhouette. Keep the
    // distant forearm/hand behind the body and the cap well away from the neck;
    // the anatomical shoulder and all workstation coordinates stay untouched.
    c.save()
    const torsoCentre = project([cxw,cyw,topZ])
    c.beginPath()
    c.rect(torsoCentre[0]-scale,torsoCentre[1]-0.065*scale,0.88*scale,0.25*scale)
    c.clip()
    const capEnd = pose.shoulders[0].map((v,i) => v+(pose.elbows[0][i]-v)*0.38)
    drawLimb(c,project(pose.shoulders[0]),project(capEnd),armW,armBase)
    c.restore()
    // Collar + neck. The collar (clothes, wider) frames the neck, and the head
    // sits low enough that the neck is nearly all covered — a bare skin
    // cylinder on the shoulders read as a bald patch.
    drawFigureBand(c, ox, oy, cxw, cyw, topZ - 0.07, S.collarTopZ + typing, S.collarR,
      scale, shade(pcolor, -0.14))
    drawFigureBand(c, ox, oy, cxw, cyw, topZ - 0.08, S.neckTopZ + typing, S.neckR,
      scale, P.skin)

    // Head: shaded sphere + hair; the blink is a rare, quick squash. Facing is
    // the DESK direction (-y in world = up-right on screen), so we see the back
    // of the head — the sitter is looking at the monitor, not out at us.
    headR = S.headR * scale
    ;[hx, hy] = screenPt(ox, oy, cxw, cyw, S.headCz + typing, scale)
    const blink = Math.sin(tSec * 1.4 + index * 2.1) > 0.965 ? 0.14 : 1
    drawHead(c, hx, hy, headR, {
      skin: P.skin,
      skinShadow: P.skinShadow,
      hair: P.hair,
      hairLit: P.hairLit,
      facing: DESK_FACING,
      blink,
    })
    }

    // Backrest paints after the sitter so it occludes their back.
    drawChairBack(mascotSeat)

    // Floating name label just above the head.
    const nameFontPx = 10
    c.font = nameFontPx + 'px system-ui, -apple-system, "Segoe UI", sans-serif'
    c.textAlign = 'center'
    const nameBaseY = hy - headR - 6
    drawNameBadge(c, profileName(entry), hx, nameBaseY, {
      fontPx: nameFontPx,
      textColor: nameInk(pcolor, P),
      borderColor: P.pillBorder,
      pillColor: P.pillColor,
      dotColor: null,
    })
    drawAgentLines(c, entry, hx, nameBaseY - (nameFontPx + 4), 9, P, pcolor)
    c.textAlign = 'start'
  } else {
    // Empty chair (idle/offline): still draw the backrest for a complete chair.
    drawChairBack()
  }

  // When NOT busy, the desk is empty (idle -> person is in the lounge;
  // offline -> person hasn't shown up). Still label the empty desk above the
  // chair so you can tell whose station it is. Offline reads dim (grey);
  // idle reads in the profile color.
  if (!busy && !entry.__away && !entry.__seated && !entry.__vacant) {
    const [dnx, dny] = iso(monX + 0.4, monY + 0.4, 2.1, scale)
    const deskNameFontPx = 10
    c.save()
    c.globalAlpha = 1
    c.font = deskNameFontPx + 'px system-ui, -apple-system, "Segoe UI", sans-serif'
    c.textAlign = 'center'
    drawNameBadge(c, profileName(entry), ox + dnx, oy + dny, {
      fontPx: deskNameFontPx,
      textColor: online ? nameInk(pcolor, P) : P.offlineNameColor,
      borderColor: P.pillBorder,
      pillColor: P.pillColor,
      dotColor: null,
    })
    if (entry.kind === 'agent') {
      c.font = '9px system-ui, -apple-system, "Segoe UI", sans-serif'
      drawNameBadge(c, shortModel(entry.model), ox + dnx, oy + dny - (deskNameFontPx + 4), {
        fontPx: 9,
        textColor: P.mode === 'light' ? '#3a3f45' : '#aab4c3',
        borderColor: P.pillBorder,
        pillColor: P.pillColor,
        dotColor: null,
      })
    }
    c.textAlign = 'start'
    c.restore()
  }

  c.restore()
}

function drawLoungeAvatar(c, ox, oy, scale, slot, entry, index, tSec, idx, palette) {
  const { stroke, textSec, textTer, accent, P } = palette
  const online = !!entry.online
  const alpha = online ? 1 : 0.35
  const pcolor = entryColor(entry, accent)
  const pose = loungePose(slot, entry.profile, online ? tSec : 0)
  const project = p => screenPt(ox,oy,...p,scale)

  c.save()
  c.globalAlpha = alpha

  // Stool: a neutral column with a seat cushion on top, so the sitter has
  // something to sit on and legs that reach the floor.
  softShadow(c, ox, oy, slot.x, slot.y - 0.14, 0.62, scale, P.shadowInk, 0.26)
  drawCylinder(c, ox, oy, slot.x, slot.y, 0, 0.38, 0.28, scale, P.chairPost)
  drawCylinder(c, ox, oy, slot.x, slot.y, 0.38, 0.45, 0.33, scale, P.stool)
  drawIsoDiscSoft(c, ox, oy, slot.x, slot.y, 0.455, 0.33, scale, P.chairTop, { top: 0.16 })

  let headR, headCZ
  if (isMascot(entry)) {
    const mm = fxMascot(c, ox, oy, scale, entry, tSec,
      { x: slot.x, y: slot.y, z: 0.47, ax: 'y', sg: 1, sit: true, moving: false })
    headR = 0.1
    headCZ = mm.topZ - headR
  } else {
  const seatZ = pose.seatZ
  const legW = Math.max(1.5, 0.17 * scale)
  for (const leg of pose.legs) {
    const hip=project(leg.hip), knee=project(leg.knee), foot=project(leg.foot)
    drawLimb(c,hip,knee,legW,P.trouser)
    drawLimb(c,knee,foot,legW*0.86,P.trouser)
    figurePoly(c,[[foot[0]-legW*.45,foot[1]-legW*.22],[foot[0]+legW*.65,foot[1]-legW*.15],[foot[0]+legW,foot[1]+legW*.40],[foot[0]-legW*.35,foot[1]+legW*.45]],P.shoe)
  }
  const topZ = pose.topZ
  const armW = Math.max(1.4, 0.145 * scale)
  const handBase = shade(pcolor,-0.16)
  // Far sleeve disappears behind the body; its hand rests visibly on the knee.
  drawPoseArm(c,project,pose.shoulders[0],pose.elbows[0],pose.lapHand,armW,handBase,P.skin)
  drawFigureTorso(c,ox,oy,slot.x,slot.y,seatZ,topZ,.26,scale,pcolor,P.trouser)
  drawFigureBand(c,ox,oy,slot.x,slot.y,topZ-0.03,topZ+0.11,0.105,scale,P.skin)
  headR = pose.headR
  headCZ = pose.head[2]
  const [hx,hy] = project(pose.head)
  const blink = Math.sin(tSec * 1.4 + idx * 2.1) > 0.965 ? 0.14 : 1
  drawHead(c, hx, hy, headR * scale, {
    skin: P.skin,
    skinShadow: P.skinShadow,
    hair: P.hair,
    hairLit: P.hairLit,
    facing: LOUNGE_FACING,
    blink,
  })

  // Near arm and cup share one pose. Cup rim stops at the LOWER lip, not
  // through the face; cup body and grasp paint in front of the raised forearm.
  drawPoseArm(c,project,pose.shoulders[1],pose.elbows[1],pose.hand,armW,handBase,P.skin)
  if (online) {
    const [cupX,cupY,cupZ] = pose.cup
    drawCylinder(c,ox,oy,cupX,cupY,cupZ-0.055,cupZ+0.08,0.085,scale,'#f2ede4')
    drawIsoDiscSoft(c,ox,oy,cupX,cupY,cupZ+0.082,0.067,scale,'#76543b')
    const hp=project(pose.hand)
    drawPalm(c,hp,armW*.85,P.skin,true)
  }
  }

  // Floating name label just above the head disc.
  // Draw at full opacity (outside the avatar's dimming alpha) so the name
  // stays legible even when the avatar is offline/greyed.
  const [nhx, nhy] = iso(slot.x, slot.y, headCZ + headR, scale)
  const drawLabels = () => {
  // Agents stagger their pills (odd stools lift) so neighbours stay readable.
  const nameY = oy + nhy - 6 - (entry.kind === 'agent' ? (idx % 3) * 24 : 0)
  const nameFontPx = 10
  c.save()
  c.globalAlpha = 1
  c.font = nameFontPx + 'px system-ui, -apple-system, "Segoe UI", sans-serif'
  c.textAlign = 'center'
  drawNameBadge(c, profileName(entry), ox + nhx, nameY, {
    fontPx: nameFontPx,
    textColor: nameInk(pcolor, P),
    borderColor: P.pillBorder,
    pillColor: P.pillColor,
    dotColor: null,
  })

  // Idle duration — only for online, non-busy avatars with a valid idle_since.
  // (drawLoungeAvatar is only called when !busy, so we just check online + idle_since.)
  if (entry.kind === 'agent') {
    drawAgentLines(c, entry, ox + nhx, nameY - (nameFontPx + 4), 9, P, pcolor, true)
  } else if (online && entry.idle_since != null && Number.isFinite(entry.idle_since)) {
    const elapsedMs = Date.now() - entry.idle_since * 1000
    const idleFontPx = 9
    c.font = idleFontPx + 'px system-ui, -apple-system, "Segoe UI", sans-serif'
    // Profile-colored text on the dark pill, same as the name, so it reads
    // clearly. Placed ABOVE the name pill (smaller screen-y) so it never
    // overlaps the avatar's head/body which sit below the name.
    drawNameBadge(c, formatIdle(elapsedMs), ox + nhx, nameY - (nameFontPx + 2), {
      fontPx: idleFontPx,
      textColor: nameInk(pcolor, P),
      borderColor: P.pillBorder,
      pillColor: P.pillColor,
      dotColor: null,
    })
  }
  c.textAlign = 'start'
  c.restore()
  }
  // Labels paint after every lounge avatar, so no body covers a neighbour's pill.
  if (palette.lateLabels) palette.lateLabels.push(drawLabels)
  else drawLabels()

  c.restore()
}

// ---------------------------------------------------------------------------
// React components.
// ---------------------------------------------------------------------------
function OfficeCanvas({ entries, selectedIndex, onPick }) {
  const containerRef = useRef(null)
  const canvasRef = useRef(null)
  const rafRef = useRef(0)
  const startRef = useRef(0)
  const entriesRef = useRef(entries)
  // Transform of the last drawn frame, so a click can be hit-tested against the
  // exact projection the pixels came from.
  const frameRef = useRef(null)
  const selectedRef = useRef(selectedIndex)
  const onPickRef = useRef(onPick)
  // Zoom/pan view. The rAF loop reads the ref (it must see the newest value
  // without re-subscribing); the state copy drives the overlay readout.
  const [view, updateView] = useState({ zoom: 1, panX: 0, panY: 0 })
  const viewRef = useRef(view)
  const setView = (next) => {
    // Native wheel events can arrive before React commits the next render.
    viewRef.current = next
    updateView(next)
  }
  const dragRef = useRef(null)
  const suppressClickRef = useRef(false)
  const [dragging, setDragging] = useState(false)

  useEffect(() => {
    entriesRef.current = entries
  }, [entries])

  useEffect(() => {
    selectedRef.current = selectedIndex
  }, [selectedIndex])

  useEffect(() => {
    onPickRef.current = onPick
  }, [onPick])

  useEffect(() => {
    const container = containerRef.current
    const canvas = canvasRef.current
    if (!container || !canvas) return
    const c2 = canvas.getContext('2d')
    if (!c2) return

    const resize = () => {
      const rect = container.getBoundingClientRect()
      const dpr = Math.max(1, Math.min(3, window.devicePixelRatio || 1))
      const w = Math.max(200, Math.floor(rect.width))
      const h = Math.max(200, Math.floor(rect.height))
      canvas.style.width = w + 'px'
      canvas.style.height = h + 'px'
      canvas.width = Math.floor(w * dpr)
      canvas.height = Math.floor(h * dpr)
    }
    resize()

    const ro = new ResizeObserver(() => resize())
    ro.observe(container)

    startRef.current = OFFICE_T0

    const tick = (now) => {
      rafRef.current = 0
      if (!document.hidden) {
        const tSec = (now - startRef.current) / 1000
        try {
          frameRef.current = drawFrame(
            canvas, c2, entriesRef.current || [], tSec, selectedRef.current,
            viewRef.current,
          )
        } catch (err) {
          // Never let a draw error kill the loop.
          // eslint-disable-next-line no-console
          console.error('[office-3d] draw error', err)
        }
      }
      rafRef.current = requestAnimationFrame(tick)
    }
    rafRef.current = requestAnimationFrame(tick)

    const onVis = () => {
      if (!document.hidden && rafRef.current === 0) {
        rafRef.current = requestAnimationFrame(tick)
      }
    }
    document.addEventListener('visibilitychange', onVis)

    return () => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current)
      rafRef.current = 0
      ro.disconnect()
      document.removeEventListener('visibilitychange', onVis)
    }
  }, [])

  // Canvas box + scene layout, from the LIVE DOM (not props), so a zoom always
  // uses the same numbers drawFrame just used.
  const viewport = () => {
    const rect = containerRef.current
      ? containerRef.current.getBoundingClientRect()
      : null
    const count = stationMap(entriesRef.current || []).desks
    return {
      cssW: Math.max(200, rect ? Math.floor(rect.width) : 640),
      cssH: Math.max(200, rect ? Math.floor(rect.height) : 400),
      L: sceneLayout(count),
    }
  }

  // Zoom keeping the point under (ax, ay) — the cursor for wheel, the canvas
  // centre for the buttons — pinned to its screen position.
  const applyZoom = (nextZoom, ax, ay) => {
    const vp = viewport()
    setView(zoomAbout(vp.cssW, vp.cssH, vp.L, viewRef.current, nextZoom, ax, ay))
  }
  const resetView = () => setView({ zoom: 1, panX: 0, panY: 0 })

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const handleWheel = (event) => {
      // React delegates wheel passively; use a native non-passive listener so
      // modifier-wheel/pinch can cancel browser zoom. Plain wheel still scrolls.
      if (!event.ctrlKey && !event.metaKey) return
      event.preventDefault()
      const rect = canvas.getBoundingClientRect()
      const delta = event.deltaMode === 1 ? event.deltaY * 16 : event.deltaY
      const factor = Math.pow(1.0018, -delta)
      applyZoom(
        viewRef.current.zoom * factor,
        event.clientX - rect.left,
        event.clientY - rect.top,
      )
    }
    canvas.addEventListener('wheel', handleWheel, { passive: false })
    return () => canvas.removeEventListener('wheel', handleWheel)
    // Captured helpers read live DOM/entriesRef/viewRef, not render-time state.
  }, [])

  // Drag to pan. A press that never moves is still a click, so the desk pick
  // keeps working; once the pointer travels past a few px it becomes a pan and
  // the click that follows the release is swallowed.
  const handlePointerDown = (event) => {
    if (event.button !== 0) return
    dragRef.current = {
      id: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      panX: viewRef.current.panX,
      panY: viewRef.current.panY,
      moved: false,
    }
  }

  const handlePointerMove = (event) => {
    const d = dragRef.current
    if (!d || d.id !== event.pointerId) return
    const dx = event.clientX - d.x
    const dy = event.clientY - d.y
    if (!d.moved) {
      if (Math.abs(dx) < 3 && Math.abs(dy) < 3) return
      d.moved = true
      setDragging(true)
      try {
        event.currentTarget.setPointerCapture(event.pointerId)
      } catch (err) {
        // Capture is a nicety; the drag works without it.
      }
    }
    setView({ zoom: viewRef.current.zoom, panX: d.panX + dx, panY: d.panY + dy })
  }

  const endDrag = (event) => {
    const d = dragRef.current
    if (!d) return
    dragRef.current = null
    if (!d.moved) return
    suppressClickRef.current = true
    setDragging(false)
    try {
      event.currentTarget.releasePointerCapture(d.id)
    } catch (err) {
      // Already released.
    }
  }

  // Click a desk -> report the profile (or null for a miss). The canvas draws in
  // logical CSS px (drawFrame scales the context by dpr itself), so clientX/Y
  // minus the element rect is already in the frame's coordinate space.
  const handleClick = (event) => {
    if (suppressClickRef.current) {
      suppressClickRef.current = false
      return
    }
    const pick = onPickRef.current
    if (!pick) return
    const frame = frameRef.current
    const list = entriesRef.current || []
    if (!frame) return
    const rect = event.currentTarget.getBoundingClientRect()
    const index = hitTestDesks(
      list, frame, event.clientX - rect.left, event.clientY - rect.top,
    )
    pick(index >= 0 ? list[index] : null)
  }

  const zoomPct = Math.round(view.zoom * 100)
  const atFit = view.zoom === 1 && view.panX === 0 && view.panY === 0
  const btn =
    'px-1.5 py-1 leading-none rounded text-[var(--ui-text-secondary)] ' +
    'hover:bg-[rgba(127,127,127,0.18)] active:bg-[rgba(127,127,127,0.28)]'

  return jsxs('div', {
    ref: containerRef,
    className: cn('relative w-full h-full min-h-[380px] select-none'),
    children: [
      jsx('canvas', {
        ref: canvasRef,
        onClick: handleClick,
        onPointerDown: handlePointerDown,
        onPointerMove: handlePointerMove,
        onPointerUp: endDrag,
        onPointerCancel: endDrag,
        onDoubleClick: resetView,
        style: { touchAction: 'none' },
        title: 'Click a desk to inspect · ⌘/Ctrl + scroll to zoom · drag to pan · double-click to fit',
        className: cn(
          'block w-full h-full rounded-md border border-[var(--ui-stroke-secondary)]',
          onPick ? (dragging ? 'cursor-grabbing' : 'cursor-grab') : '',
        ),
      }),
      jsxs('div', {
        className:
          'absolute right-2 top-2 flex items-center gap-0.5 rounded-md ' +
          'border border-[var(--ui-stroke-secondary)] bg-[var(--ui-bg)] px-0.5 py-0.5 ' +
          'text-xs shadow-sm',
        children: [
          jsx('button', {
            type: 'button',
            className: btn,
            title: 'Zoom out',
            onClick: () => applyZoom(view.zoom / 1.3),
            children: '\u2212',
          }),
          jsx('button', {
            type: 'button',
            className: cn(btn, 'min-w-[3.4rem] text-center font-medium tabular-nums'),
            title: 'Back to fit (100%)',
            onClick: resetView,
            children: zoomPct + '%',
          }),
          jsx('button', {
            type: 'button',
            className: btn,
            title: 'Zoom in',
            onClick: () => applyZoom(view.zoom * 1.3),
            children: '+',
          }),
        ],
      }),
      atFit
        ? jsx('span', {
            className:
              'absolute left-2 bottom-2 pointer-events-none text-[10px] ' +
              'text-[var(--ui-text-tertiary)]',
            children: '\u2318/Ctrl + scroll to zoom \u00b7 drag to pan',
          })
        : null,
    ],
  })
}

// ---------------------------------------------------------------------------
// Preferences (desktop-half-local, persisted with ctx.storage).
// ---------------------------------------------------------------------------
const PREFS_KEY = 'prefs'
const PREFS_DEFAULTS = {
  pollSeconds: 5,
  hideOffline: false,
  notifyOnChange: false,
  excludedProfileIds: [],
}
const POLL_CHOICES = ['2', '5', '15', '60']

function readPrefs(ctx) {
  let stored = {}
  try {
    stored = ctx.storage.get(PREFS_KEY, {}) || {}
  } catch (err) {
    stored = {}
  }
  const merged = { ...PREFS_DEFAULTS, ...stored }
  // Tolerate a hand-edited or older stored value.
  const secs = Number(merged.pollSeconds)
  merged.pollSeconds =
    Number.isFinite(secs) && secs >= 2 && secs <= 300
      ? Math.round(secs)
      : PREFS_DEFAULTS.pollSeconds
  merged.hideOffline = !!merged.hideOffline
  merged.notifyOnChange = !!merged.notifyOnChange
  merged.excludedProfileIds = Array.isArray(merged.excludedProfileIds)
    ? [...new Set(merged.excludedProfileIds.filter((id) => typeof id === 'string'))]
    : []
  return merged
}

function enabledProfiles(entries, excludedProfileIds) {
  const excluded = new Set(Array.isArray(excludedProfileIds) ? excludedProfileIds : [])
  return (Array.isArray(entries) ? entries : []).filter((e) => e && !excluded.has(e.profile))
}

// Aggregate the per-profile entries into the numbers the chips show.
function summarize(entries) {
  const list = Array.isArray(entries) ? entries : []
  let online = 0, busy = 0, sessions = 0, tokens = 0, cost = 0, agents = 0
  for (const e of list) {
    if (!e || typeof e !== 'object') continue
    if (e.kind === 'agent') {
      online++
      if (e.busy) busy++
      continue
    }
    if (e.online) online++
    if (e.busy) busy++
    sessions += Number(e.active_sessions) || 0
    tokens += Number(e.tokens_total) || 0
    cost += Number(e.cost_total) || 0
    agents += Number(e.active_agents) || 0
  }
  return { online, busy, sessions, tokens, cost, agents }
}

// Settings ▸ Plugins ▸ Office 3D. Built from the app's own settings rows so it
// looks like core Settings.
function OfficeSettingsPage({ ctx, prefs, update }) {
  const { pollSeconds, hideOffline, notifyOnChange, excludedProfileIds } = useValue(prefs)
  const query = useOfficeQuery(ctx, pollSeconds)
  const profiles = Array.isArray(query.data) ? query.data : []
  return jsxs('div', {
    className: 'flex flex-col',
    children: [
      jsx(ListRow, {
        title: 'Refresh interval',
        description:
          'How often the office asks the backend for profile state. The canvas animates continuously; this only controls the data poll.',
        action: jsx(SegmentedControl, {
          value: String(pollSeconds),
          onChange: (value) => update({ pollSeconds: Number(value) }),
          options: POLL_CHOICES.map((s) => ({ id: s, label: s + 's' })),
        }),
      }),
      jsx(ToggleRow, {
        checked: hideOffline,
        label: 'Hide offline profiles',
        description:
          'Draw only profiles that are online, so the office shows what is actually running.',
        onChange: (on) => update({ hideOffline: on }),
      }),
      jsx(ToggleRow, {
        checked: notifyOnChange,
        label: 'Notify when a profile changes state',
        description:
          'A desktop toast when a profile goes busy, idle or offline. The status-bar chip is the poller, so keep it enabled for this to fire.',
        onChange: (on) => update({ notifyOnChange: on }),
      }),
      jsxs('section', {
        className: 'flex flex-col gap-2 py-3',
        'aria-label': 'Visible profiles',
        children: [
          jsx('h3', { className: 'text-sm font-semibold text-[var(--ui-text-secondary)]', children: 'Visible profiles' }),
          jsx('p', { className: 'text-xs text-[var(--ui-text-tertiary)]', children: 'Choose which profiles appear in the office. New profiles are shown by default; this does not stop their gateways.' }),
          query.isError ? jsx('p', { children: 'Could not load profiles. Check the backend and try again.' }) : null,
          query.isLoading ? jsx('p', { children: 'Loading profiles…' }) : null,
          jsx('div', {
            className: 'flex flex-wrap gap-2',
            children: profiles.map((entry) => {
              const enabled = !excludedProfileIds.includes(entry.profile)
              return jsx('button', {
                type: 'button',
                'aria-pressed': enabled,
                className: 'rounded-md border px-3 py-1 text-sm',
                style: {
                  backgroundColor: enabled ? 'var(--ui-accent)' : 'var(--ui-bg-tertiary)',
                  color: enabled ? 'var(--ui-bg-editor)' : 'var(--ui-text-primary)',
                  borderColor: enabled ? 'var(--ui-accent)' : 'var(--ui-stroke-secondary)',
                },
                onClick: () => update((current) => ({
                  excludedProfileIds: current.excludedProfileIds.includes(entry.profile)
                    ? current.excludedProfileIds.filter((id) => id !== entry.profile)
                    : [...current.excludedProfileIds, entry.profile],
                })),
                children: entry.profile,
              }, entry.profile)
            }),
          }),
        ],
      }),
    ],
  })
}

// Status-bar chip: a one-glance summary that is always mounted, so it is also
// where the optional state-change notifications come from.
function OfficeStatusChip({ ctx, prefs }) {
  const { pollSeconds, notifyOnChange, hideOffline, excludedProfileIds } = useValue(prefs)
  const epoch = useGatewayActivationEpoch()
  const query = useOfficeQuery(ctx, pollSeconds)
  const entries = useMemo(() => {
    const enabled = enabledProfiles(query.data, excludedProfileIds)
    return hideOffline ? enabled.filter((e) => e.online) : enabled
  }, [query.data, excludedProfileIds, hideOffline])
  const stats = useMemo(() => summarize(entries), [entries])

  // Opt-in: toast when a profile changes state. Seeded from the first payload
  // so enabling the setting (or opening the app) never fires a burst.
  const seenRef = useRef(null)
  useEffect(() => {
    if (!notifyOnChange) { seenRef.current = null; return }
    const next = new Map()
    for (const e of entries) {
      if (e && e.profile) {
        next.set(e.profile, e.busy ? 'busy' : e.online ? 'idle' : 'offline')
      }
    }
    const prev = seenRef.current?.epoch === epoch ? seenRef.current.states : null
    seenRef.current = { epoch, states: next }
    if (!prev || next.size === 0) return
    for (const [profile, state] of next) {
      const before = prev.get(profile)
      if (before && before !== state) {
        host.notify({
          kind: 'info',
          title: 'Office 3D',
          message: profileName(entries.find(e => e && e.profile === profile)) + ' is now ' + state,
          action: { label: 'Open office', onClick: () => host.navigate(OFFICE_PATH) },
        })
      }
    }
  }, [entries, notifyOnChange, epoch])

  const hasData = Array.isArray(query.data)
  const label = !hasData
    ? '—'
    : stats.busy > 0
      ? stats.busy + ' busy'
      : stats.online + ' online'

  return jsx(Tip, {
    label:
      'Office 3D — ' + stats.online + ' online · ' + stats.busy + ' busy · ' +
      stats.sessions + ' active session' + (stats.sessions === 1 ? '' : 's'),
    children: jsxs('button', {
      type: 'button',
      onClick: () => host.navigate(OFFICE_PATH),
      className: cn(
        'inline-flex h-full items-center gap-1 px-1.5 text-[0.6875rem]',
        'text-(--ui-text-tertiary) hover:text-(--ui-text-secondary)',
      ),
      children: [
        jsx('span', { 'aria-hidden': true, children: '🏢' }),
        jsx('span', { className: 'tabular-nums', children: label }),
      ],
    }),
  })
}

// Page overview uses enabled profiles, including offline ones.
function profileOverview(entries) {
  const list = Array.isArray(entries) ? entries : []
  let working = 0, idle = 0, offline = 0
  for (const e of list) {
    if (!e.online) offline++
    else if (e.busy) working++
    else idle++
  }
  return { total: list.length, working, idle, offline }
}

function officeView(entries, hideOffline, selectedProfile, excludedProfileIds) {
  const all = enabledProfiles(entries, excludedProfileIds)
  const visible = hideOffline ? all.filter((e) => e.online) : all
  // Offline-only filtering retains selection; explicitly disabled profiles do not.
  const selected = all.find((e) => e.profile === selectedProfile) || null
  return { all, visible, selected, selectedIndex: selected ? visible.indexOf(selected) : -1 }
}

function OfficeOverview({ entries }) {
  const stats = profileOverview(entries)
  return jsxs('section', {
    'aria-label': 'Global profile overview',
    'data-office-overview': true,
    className: 'flex flex-col gap-2',
    children: [
      jsx('div', {
        className: 'grid grid-cols-2 sm:grid-cols-4 gap-2',
        children: [['total', 'Total'], ['working', 'Working'], ['idle', 'Idle'], ['offline', 'Offline']].map(([key, label]) =>
          jsxs('div', {
            className: 'flex items-baseline gap-2 px-3 py-2 rounded-md border border-[var(--ui-stroke-secondary)]',
            children: [
              jsx('span', { className: 'text-lg font-semibold tabular-nums text-[var(--ui-text-secondary)]', 'data-count': key, children: stats[key] }),
              jsx('span', { className: 'text-xs text-[var(--ui-text-tertiary)]', children: label }),
            ],
          }, key)),
      }),
      jsx('p', {
        className: 'text-xs text-[var(--ui-text-tertiary)]',
        children: 'Enabled profiles · Working = online with recent session activity · Idle = online, not working · Offline = not online.',
      }),
    ],
  })
}

// ---------------------------------------------------------------------------
// Opening a profile in the main window.
// ---------------------------------------------------------------------------

// Always-available door: a fresh chat draft in that profile (the app switches
// the active backend for us).
function openProfileChat(profile, label) {
  try {
    host.newChat(profile)
  } catch (err) {
    host.notifyError(err, 'Could not open ' + label + "'s chat")
  }
}

// Resolve a profile's most recent session through the app's OWN RPC, so we can
// open it core-style. Only session METADATA is read here (id/title/timestamps) —
// never message content. Returns null when nothing resolves, and the caller
// falls back to a fresh chat. Any RPC failure (older gateway, unknown profile,
// a rejected param) degrades to null rather than throwing.
async function resolveLatestSession(profile) {
  try {
    const res = await host.request('session.list', {
      profile,
      limit: 1,
      scope: 'stored',
    })
    const rows = res && Array.isArray(res.sessions) ? res.sessions : []
    const first = rows[0]
    const id = first && (first.session_id || first.id)
    return id ? String(id) : null
  } catch (err) {
    return null
  }
}

function openStoredSession(profile, sessionId) {
  Promise.resolve(host.openSession(sessionId, { profile })).catch((err) =>
    host.notifyError(err, 'Could not open that session'),
  )
}

// One label/value row in the detail panel.
function OfficeMetric({ label, value, tone }) {
  return jsxs('div', {
    className: 'flex items-baseline justify-between gap-3',
    children: [
      jsx('span', {
        className: 'text-xs text-[var(--ui-text-tertiary)]',
        children: label,
      }),
      jsx('span', {
        className: 'text-sm font-semibold tabular-nums text-[var(--ui-text-secondary)]',
        style: tone ? { color: tone } : undefined,
        children: value,
      }),
    ],
  })
}

function OfficeDetailPanel({ entry, onClose }) {
  const pcolor = entryColor(entry, '#888')
  const state = entry.busy ? 'busy' : entry.online ? 'idle' : 'offline'
  const [sessionId, setSessionId] = useState(null)

  // Resolve the profile's newest session lazily, so "Open latest session" only
  // shows up when there is one to open.
  useEffect(() => {
    let cancelled = false
    setSessionId(null)
    if (entry.kind === 'agent') return () => {}
    resolveLatestSession(entry.profile).then((id) => {
      if (!cancelled) setSessionId(id)
    })
    return () => {
      cancelled = true
    }
  }, [entry.profile])

  const idle =
    entry.online && !entry.busy && typeof entry.idle_since === 'number'
      ? formatIdle(Date.now() - entry.idle_since * 1000)
      : null

  const button = (label, onClick, primary) =>
    jsx('button', {
      type: 'button',
      onClick,
      className: cn(
        'px-2.5 py-1 rounded-md text-xs font-medium border',
        primary
          ? 'border-[var(--ui-accent)] text-[var(--ui-accent)] hover:bg-[var(--ui-accent)] hover:text-[var(--ui-bg)]'
          : 'border-[var(--ui-stroke-secondary)] text-[var(--ui-text-secondary)] hover:text-[var(--ui-text)]',
      ),
      children: label,
    })

  return jsxs('div', {
    className: 'flex flex-col gap-2.5 p-3 rounded-md border border-[var(--ui-stroke-secondary)] bg-[var(--ui-bg)]',
    children: [
      jsxs('div', {
        className: 'flex flex-wrap items-center gap-2 min-w-0',
        children: [
          jsx('span', {
            className: 'inline-block h-2.5 w-2.5 rounded-full shrink-0',
            style: { backgroundColor: pcolor },
          }),
          jsx('span', {
            className: 'min-w-0 max-w-full text-sm font-semibold text-[var(--ui-text-secondary)] truncate',
            children: profileName(entry),
          }),
          jsx('span', {
            className: 'text-xs text-[var(--ui-text-tertiary)]',
            children: idle ? '· ' + state + ' · ' + idle : '· ' + state,
          }),
          jsx('span', { className: 'flex-1' }),
          jsx('button', {
            type: 'button',
            onClick: onClose,
            title: 'Close',
            'aria-label': 'Close profile details',
            className: 'text-xs text-[var(--ui-text-tertiary)] hover:text-[var(--ui-text-secondary)]',
            children: '✕',
          }),
        ],
      }),
      ...(entry.kind === 'agent' ? [
        jsx(OfficeMetric, { label: 'Role', value: entry.display_name + (entry.note ? ' · ' + entry.note : '') }),
        jsx(OfficeMetric, { label: 'Model', value: entry.model, tone: pcolor }),
        jsx(OfficeMetric, { label: entry.busy ? 'At the PC for' : 'Worked for', value: formatWork(agentWorkMs(entry, Date.now())) }),
        jsx(OfficeMetric, { label: 'Tool calls', value: String(entry.tool_calls | 0) }),
        jsx(OfficeMetric, { label: 'Session tokens', value: formatCompact(Number(entry.tokens_total) || 0) }),
      ] : [
      jsx(OfficeMetric, { label: 'Sessions active in last 90s', value: String(entry.active_sessions | 0) }),
      jsx(OfficeMetric, { label: 'Unended recorded sessions', value: String(entry.open_sessions | 0) }),
      jsx(OfficeMetric, { label: 'Gateway-reported agents', value: String(entry.active_agents | 0) }),
      jsx(OfficeMetric, { label: 'Recorded-session tokens', value: formatCompact(Number(entry.tokens_total) || 0) }),
      ]),
      jsx(OfficeMetric, {
        label: 'Recorded-session cost',
        value: '$' + (Number(entry.cost_total) || 0).toFixed(2),
        tone: Number(entry.cost_total) > 0 ? '#ffd479' : undefined,
      }),
      jsxs('div', {
        className: 'flex flex-wrap gap-2 pt-0.5',
        children: [
          entry.kind === 'agent' ? null : button('Open chat', () => openProfileChat(entry.profile, profileName(entry)), true),
          sessionId
            ? button('Open latest session', () => openStoredSession(entry.profile, sessionId))
            : null,
        ],
      }),
      jsx('div', {
        className: 'text-[10px] leading-snug text-[var(--ui-text-tertiary)]',
        children:
          'Usage sums all recorded sessions in this profile’s state.db, not today or this visit. Tokens = input + output; cost = actual USD, falling back to estimated. Missing or unreadable data returns zero. Recent activity does not necessarily mean a running task; unended sessions may be stale. Agents are gateway-reported, not live desktop chats.',
      }),
    ],
  })
}

function OfficeLeaderboard({ entries, selectedProfile, onSelect }) {
  const [metric, setMetric] = useState('tokens')
  const rows = useMemo(() => {
    const list = (Array.isArray(entries) ? entries : []).slice()
    list.sort((a, b) => leaderValue(b, metric) - leaderValue(a, metric))
    return list
  }, [entries, metric])

  const body = rows.map((entry, i) =>
    jsxs('button', {
      type: 'button',
      onClick: () => onSelect(entry),
      'data-profile-row': entry.profile,
      className: cn(
        'flex w-full min-w-0 items-center gap-2 px-2 py-2 rounded-md text-left',
        entry.profile === selectedProfile
          ? 'bg-[var(--ui-accent)]/15'
          : 'hover:bg-[var(--ui-bg)]',
      ),
      children: [
        jsx('span', {
          className: 'w-4 text-right text-[10px] tabular-nums text-[var(--ui-text-tertiary)]',
          children: String(i + 1),
        }),
        jsx('span', {
          className: 'inline-block h-2 w-2 rounded-full shrink-0',
          style: { backgroundColor: entryColor(entry, '#888') },
        }),
        jsx('span', {
          className: 'flex-1 min-w-0 truncate text-xs text-[var(--ui-text-secondary)]',
          children: profileName(entry) + ' (' + entry.profile + ')',
        }),
        jsx('span', {
          className: 'text-xs font-semibold tabular-nums text-[var(--ui-text-secondary)]',
          children: metric === 'tokens'
            ? formatCompact(Number(entry.tokens_total) || 0)
            : '$' + (Number(entry.cost_total) || 0).toFixed(2),
        }),
      ],
    }, entry.profile))

  return jsxs('div', {
    className: 'flex flex-col gap-2 p-3 rounded-md border border-[var(--ui-stroke-secondary)] bg-[var(--ui-bg)]',
    children: [
      jsxs('div', {
        className: 'flex flex-wrap items-center justify-between gap-2',
        children: [
          jsx('span', {
            className: 'text-xs font-semibold text-[var(--ui-text-secondary)]',
            children: 'Recorded-session usage',
          }),
          jsx(SegmentedControl, {
            value: metric,
            onChange: (value) => setMetric(value === 'cost' ? 'cost' : 'tokens'),
            options: [
              { id: 'tokens', label: 'tokens' },
              { id: 'cost', label: 'cost' },
            ],
          }),
        ],
      }),
      body.length
        ? jsx('div', { className: 'flex flex-col gap-0.5 max-h-[360px] overflow-y-auto min-w-0', children: body })
        : jsx('div', {
            className: 'text-xs text-[var(--ui-text-tertiary)]',
            children: 'No profiles to rank yet.',
          }),
      jsx('div', {
        className: 'text-[10px] leading-snug text-[var(--ui-text-tertiary)]',
        children: 'Visible profiles only · All recorded sessions (not today). Cost uses actual USD or estimated fallback. Click a profile to inspect.',
      }),
    ],
  })
}

// Which number the leaderboard ranks on.
function leaderValue(entry, metric) {
  if (!entry || typeof entry !== 'object') return 0
  return metric === 'cost'
    ? Number(entry.cost_total) || 0
    : Number(entry.tokens_total) || 0
}

function OfficePage({ ctx, prefs }) {
  const { pollSeconds, hideOffline, excludedProfileIds = [] } = useValue(prefs)
  const [selectedProfile, setSelectedProfile] = useState(null)
  const epoch = useGatewayActivationEpoch()
  useEffect(() => { setSelectedProfile(null) }, [epoch])
  // Pause polling while the document is hidden (other tab / minimized).
  // Canvas rAF already stops on visibilitychange; the query must too,
  // otherwise we keep opening backend work on a page nobody sees.
  // The status-bar chip polls the same query key, so this never doubles up.
  const query = useOfficeQuery(ctx, pollSeconds)

  // Selecting a desk or a leaderboard row. Held by profile NAME, not index, so
  // it survives a re-sort or a filtered-out row.
  const pick = (entry) => setSelectedProfile(entry && entry.profile ? entry.profile : null)

  let body
  if (query.isLoading) {
    body = jsx('div', {
      className: 'w-full h-[420px]',
      children: jsx(Skeleton, { className: 'w-full h-full rounded-md' }),
    })
  } else if (query.isError) {
    body = jsx(ErrorState, {
      title: 'Could not load office state',
      description: String(query.error && query.error.message ? query.error.message : query.error || 'unknown error'),
    })
  } else {
    const { all, visible: entries, selected: selectedEntry, selectedIndex } = officeView(query.data, hideOffline, selectedProfile, excludedProfileIds)
    const empty = all.length === 0
      ? jsx(EmptyState, { title: 'No active agents', description: 'No LLM agent has had a session in the last 45 minutes.' })
      : entries.length === 0
        ? jsx(EmptyState, { title: 'Every profile is offline', description: 'Offline profiles are hidden. Turn off "Hide offline profiles" in Settings to see their desks and usage.' })
        : null
    body = jsxs('div', {
      className: 'flex flex-col gap-3 min-w-0',
      children: [
        jsx(OfficeOverview, { entries: all }),
        jsx('p', {
          className: 'text-xs text-[var(--ui-text-tertiary)]',
          'data-office-filter': true,
          children: 'Showing ' + entries.length + ' of ' + all.length + ' profiles in scene and usage list' + (hideOffline ? ' · Offline hidden' : ' · Offline included'),
        }),
        jsxs('div', {
          className: 'grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_300px] items-start gap-3 min-w-0',
          children: [
            jsx('div', {
              className: 'min-w-0',
              style: empty ? undefined : { height: 'clamp(460px, 80vh, 920px)' },
              children: empty || jsx(OfficeCanvas, { entries, selectedIndex, onPick: pick }),
            }),
            jsxs('aside', {
              'aria-label': 'Profile usage and details',
              className: 'min-w-0 w-full flex flex-col gap-2',
              children: [
                selectedEntry && selectedIndex < 0
                  ? jsx('p', { className: 'text-xs text-[var(--ui-text-tertiary)]', children: profileName(selectedEntry) + ' is hidden from the scene/list. Details remain selected.' })
                  : null,
                selectedEntry
                  ? jsx(OfficeDetailPanel, { key: selectedEntry.profile, entry: selectedEntry, onClose: () => setSelectedProfile(null) })
                  : selectedProfile && !excludedProfileIds.includes(selectedProfile)
                    ? jsx('p', { className: 'text-xs text-[var(--ui-text-tertiary)]', children: 'The selected profile is no longer in the backend response.' })
                    : null,
                jsx(OfficeLeaderboard, { entries, selectedProfile, onSelect: pick }),
              ],
            }),
          ],
        }),
      ],
    })
  }

  return jsx('div', {
    className: 'flex flex-col gap-3 p-4 w-full h-full min-h-0 min-w-0 overflow-y-auto',
    'data-office-page': true,
    children: [
      jsxs('div', {
        className: 'flex flex-wrap items-baseline justify-between gap-2',
        children: [
          jsx('h1', {
            className: 'text-lg font-semibold text-[var(--ui-text-secondary)]',
            children: 'Office 3D',
          }),
          jsx('span', {
            className: 'text-xs text-[var(--ui-text-tertiary)]',
            children:
              'Isometric 2D · click a desk to inspect · ⌘/Ctrl + scroll to zoom · ' +
              'refreshes every ' + pollSeconds + 's',
          }),
        ],
      }),
      body,
    ],
  })
}

// ---------------------------------------------------------------------------
// Plugin registration.
// ---------------------------------------------------------------------------
export default {
  id: 'office-3d',
  name: 'Office 3D',
  defaultEnabled: true,
  register(c) {
    const ctx = c
    // Desktop-half-local preferences, shared by every surface through one atom
    // and persisted with ctx.storage.
    const prefs = atom(readPrefs(ctx))
    const update = (patch) => {
      const current = prefs.get()
      const next = { ...current, ...(typeof patch === 'function' ? patch(current) : patch) }
      prefs.set(next)
      try {
        ctx.storage.set(PREFS_KEY, next)
      } catch (err) {
        // A storage failure must not break the settings page.
      }
    }
    const openOffice = () => host.navigate(OFFICE_PATH)

    c.register({
      id: 'page',
      area: ROUTES_AREA,
      data: { path: OFFICE_PATH },
      render: () => jsx(OfficePage, { ctx, prefs }),
    })
    c.register({
      id: 'nav',
      area: SIDEBAR_NAV_AREA,
      data: { path: OFFICE_PATH, label: 'Office', codicon: 'home' },
    })
    // Status-bar chip: the always-mounted summary, and the poller that feeds
    // the optional state-change notifications.
    c.register({
      id: 'status',
      area: STATUSBAR_AREAS.right,
      order: 120,
      render: () => jsx(OfficeStatusChip, { ctx, prefs }),
    })
    c.register({
      id: 'palette-open',
      area: PALETTE_AREA,
      data: {
        id: 'office-3d.open.row',
        label: 'Open Office 3D',
        keywords: ['office', 'profiles', 'agents', 'busy', 'desk'],
        // Render the live keybind combo as the row's hotkey hint.
        action: 'office-3d.open',
        run: openOffice,
      },
    })
    c.register({
      id: 'keybind-open',
      area: KEYBINDS_AREA,
      data: {
        id: 'office-3d.open',
        label: 'Open Office 3D',
        category: 'view',
        defaults: ['mod+shift+o'],
        run: openOffice,
      },
    })
    // Settings ▸ Plugins ▸ Office 3D. Feature-detected so the plugin still
    // loads on hosts that predate ctx.registerSettingsPage.
    ctx.registerSettingsPage?.({
      id: 'settings',
      title: 'Office 3D',
      icon: 'organization',
      order: 0,
      render: () => jsx(OfficeSettingsPage, { ctx, prefs, update }),
    })
  },
}