// One page per evaluation: status, the station line (AVL → CoA → Docs → QC
// sample → Decision), who has it now, then Summary / Comparison / Timeline /
// Documents. Everything is edited here; a view link shows the same page read-only.
import { state, readOnly } from '../store.js'
import { STATUS, STAGES, OUTCOMES, EVENT_KINDS, STATIONS, SAMPLE_STEPS, fmtDate, todayIso, waitTone, productNames, daysBetween } from '../model.js'
import { esc, icon, openModal, toast, confirmBox, openMenu, closeMenu, copyText } from '../ui.js'
import { pill, viewLink, evalHash } from '../parts.js'
import { parseDoc, issuesOf, tally, toEnglish, cellGap, plain, listTree } from '../../lib/doc.js'
import { cmpTable, legacyTable, tickSummary } from '../../lib/cmp.js'
import { stampToStages } from '../../lib/parse.js'
import { COLUMN, setStage, saveFields, addEntry, deleteEntry, addImages, deleteImage, logSent, setReceived, setQcResult, setDecisionDate } from '../edits.js'
import { evidenceUrls, fileUrl, linkStale } from '../data.js'
import { chatPrompt, puMessage, facts, DEFAULT_ROOT } from '../handoff.js'
import { printEvaluation } from '../print.js'
import { lookPanel, formDialog, sentDialog, dateField, expiryWord } from './tools.js'
import { signedFormFor } from '../health.js'
import { dmyInput } from '../dateInput.js'
import { zoomable } from '../zoom.js'

const isDesktop = () => !!window.electronAPI?.isElectron
const TONE_LABEL = { fail: 'Fail', missing: 'Missing', confirm: 'Confirm', pending: 'Pending', pass: 'Pass', na: 'N/A' }
const FLAGGED = ['fail', 'missing', 'confirm']
const FOLDED = ['header', 'sources', 'notes']
const SECTION_TITLE = { header: 'File header and revision notes' }
const TABS = [['summary', 'Summary'], ['comparison', 'Comparison'], ['timeline', 'Timeline'], ['documents', 'Documents']]
export const TAB_IDS = TABS.map(t => t[0])

// Page-local state, reset when another evaluation opens.
const ui = { id: null, adding: false, addKind: 'message_sent', pending: [], editing: false, showPu: false, file: null, fileSrc: {}, urls: {}, pasteTo: null, attachTo: null }
function resetPage(id) {
  if (ui.id === id) return
  ui.pending.forEach(p => URL.revokeObjectURL(p.url))
  Object.assign(ui, { id, adding: false, addKind: 'message_sent', pending: [], editing: false, showPu: false, file: null, pasteTo: null, attachTo: null })
}
export const hooks = { render: () => {} }
const row = () => state.rows.find(x => x.id === state.evalId)
const evidenceOf = evId => (state.data.evidence || []).filter(x => x.event_id === evId)
const filesOf = r => (state.data.files || []).filter(f => f.evaluation_id === r.id).sort((a, b) => (b.doc_date || '').localeCompare(a.doc_date || '') || a.name.localeCompare(b.name))

// ── Markdown bits of the comparison file ──
function md(s, { notes = true } = {}) {
  let h = esc(s)
    .replace(/&lt;br\s*\/?&gt;/gi, '<br>')
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
    .replace(/(^|[^*\w])\*([^*\n]+)\*(?!\w)/g, '$1<i>$2</i>')
    .replace(/\[\[([^\]]+)\]\]/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
  if (notes) h = h.replace(/\bNote (\d+[a-z]?)\b/g, '<button class="note-ref" data-act="note" data-value="$1">Note $1</button>')
  return h
}
export function docFor(id) {
  const entry = state.docs[id]
  if (!entry?.body) return null
  if (!entry.parsed) entry.parsed = parseDoc(toEnglish(entry.body, state.glossary || {}))
  return entry.parsed
}
const colLetter = i => String.fromCharCode(65 + i)

function grid(b, si, bi) {
  const ownNum = plain(b.head[0]) === '#'
  const cols = b.head.map((h, ci) => ci).filter(ci => !(ownNum && ci === 0))
  const issuesOnly = state.prefs.issuesOnly
  const flagged = (r, ri) => FLAGGED.includes(b.tones[ri]) || r.some((c, ci) => ci !== b.verdictCol && cellGap(c))
  const rows = b.rows.map((r, ri) => ({ r, ri })).filter(({ r, ri }) => !issuesOnly || flagged(r, ri))
  if (!rows.length) return issuesOnly ? `<p class="xl-none">${icon('check', 15)} Nothing flagged in this table.</p>` : ''
  return `
    <div class="xl-wrap"><table class="xl">
      <thead>
        <tr class="xl-letters"><th class="xl-corner"></th>${cols.map((ci, k) => `<th>${colLetter(k)}</th>`).join('')}</tr>
        <tr class="xl-head"><th class="xl-rn">${ownNum ? '#' : ''}</th>${cols.map(ci => `<th class="${ci === b.verdictCol ? 'xl-v' : ''}">${md(b.head[ci], { notes: false })}</th>`).join('')}</tr>
      </thead>
      <tbody>
        ${rows.map(({ r, ri }) => {
          const tone = b.tones[ri]
          return `<tr id="r-${si}-${bi}-${ri}" class="${tone ? `t-${tone}` : ''}">
            <th class="xl-rn" title="${tone ? TONE_LABEL[tone] : ''}">${esc(ownNum ? plain(r[0]) : ri + 1)}</th>
            ${cols.map(ci => {
              const cls = [ci === b.verdictCol ? 'xl-v' : '', ci !== b.verdictCol && cellGap(r[ci] ?? '') ? 'xl-gap' : ''].filter(Boolean).join(' ')
              return `<td class="${cls}">${md(r[ci] ?? '')}</td>`
            }).join('')}
          </tr>`
        }).join('')}
      </tbody>
    </table></div>
    ${issuesOnly && rows.length < b.rows.length ? `<p class="xl-count">${rows.length} of ${b.rows.length} rows shown</p>` : ''}`
}
// Part 2 in the QC-sheet layout: one row per test, one column per source
// (tick, limit, bold result line), in the app's greys (src/cmp.css). On a
// narrow screen each test becomes a card.
const KIND = { ref: 'ref', apm: 'apm', inc: 'inc', cand: 'cand' }
const SYM = { pass: '✓ ', confirm: '! ', missing: '– ', fail: '✕ ' }
const tbox = on => `<i class="cbox${on ? ' on' : ''}"></i>`
function tickPop(t) {
  const sum = tickSummary(t)
  const th = t.cols.map((c, k) => `<th class="${KIND[c.kind]}">${esc(c.name)}<small>${sum.counts[k]} of ${sum.total}</small></th>`).join('')
  const body = sum.groups.map(g => `<tr class="g"><td class="t">${esc(g.name)} (${g.rows.length})</td>${t.cols.map((c, k) => `<td class="n">${g.counts[k]} of ${g.rows.length}</td>`).join('')}</tr>` +
    g.rows.map(r => `<tr><td class="t">${esc(r.no)} ${md(r.test, { notes: false })}</td>${r.cells.map(c => `<td class="${KIND[c.kind]}">${tbox(c.has)}</td>`).join('')}</tr>`).join('')).join('')
  return `<span class="tsw"><button type="button" class="tsw-btn" data-act="tick-sum" aria-haspopup="true">Tick summary</button>
    <div class="tpop"><div class="tpop-in"><b class="tpop-h">Which source has which test</b>
      <div class="tscroll"><table><thead><tr><th class="plain">Test</th>${th}</tr></thead><tbody>${body}</tbody></table></div>
      <p>Ticks only. Limits and results are in the table.</p></div></div></span>`
}
function cmpGrid(t, b, si, bi) {
  const issuesOnly = state.prefs.issuesOnly
  const counts = { pass: 0, confirm: 0, missing: 0, fail: 0 }
  t.rows.forEach(r => { if (r.tone in counts) counts[r.tone]++ })
  const shown = t.rows.filter(r => !issuesOnly || (!r.divider && FLAGGED.includes(r.tone)))
  if (!shown.some(r => !r.divider)) return issuesOnly ? `<p class="xl-none">${icon('check', 15)} Nothing flagged in this table.</p>` : ''
  const head = `<tr><th class="plain c-test">Test</th>${t.cols.map(c => `<th class="csrc ${KIND[c.kind]}">${esc(c.name)}${c.ed ? `<small class="ed">${esc(c.ed)}</small>` : ''}${c.lot ? `<small>${esc(c.lot)}</small>` : ''}</th>`).join('')}<th class="vh">Verdict</th></tr>`
  const body = shown.map(r => {
    if (r.divider) return `<tr class="div"><td colspan="${t.cols.length + 2}">${esc(r.divider)}</td></tr>`
    const flag = FLAGGED.includes(r.tone)
    const cells = r.cells.map((c, k) => `<td class="csrc ${KIND[c.kind]}" data-label="${esc(t.cols[k].name)}">${tbox(c.has)}<div class="tx">${
      c.spec ? `<span>${md(c.spec)}</span>` : ''}${c.result ? `<span class="rs${c.noResult ? ' none' : ''}">${md(c.result)}</span>` : ''}${!c.spec && !c.result ? '<span class="dash">—</span>' : ''}</div></td>`).join('')
    const v = r.verdict
    return `<tr id="r-${si}-${bi}-${r.ri}"${flag ? ` class="flag t-${r.tone}"` : ''}><td class="test"><span class="no">${esc(r.no)}</span>${md(r.test)}${flag ? ' <b class="bang">!</b>' : ''}</td>${cells}<td class="vcell"><span class="vd t-${r.tone || 'other'}">${SYM[r.tone] ?? ''}${esc(v.word)}</span>${v.rest ? `<span class="vnote">${md(v.rest)}</span>` : ''}</td></tr>`
  }).join('')
  return `<div class="cmp-top">${tickPop(t)}<div class="cmp-chips">${['pass', 'confirm', 'missing', 'fail'].map(k => `<span class="cchip k-${k}${counts[k] ? '' : ' zero'}">${counts[k]} ${TONE_LABEL[k]}</span>`).join('')}</div></div>
    <div class="cmp-paper"><div class="cmp-scroll"><table class="cmpv"><thead>${head}</thead><tbody>${body}</tbody></table></div></div>
    ${issuesOnly && shown.length < t.rows.length ? `<p class="xl-count">Flagged rows only</p>` : ''}`
}
function listHtml(nodes, sec, top) {
  const ordered = nodes[0]?.num != null
  const tag = ordered ? 'ol' : 'ul'
  return `<${tag} class="fe-list">${nodes.map((n, k) => {
    const id = top && sec.kind === 'notes' ? noteId(n.text) ?? (n.num != null ? String(n.num) : null) : null
    return `<li${id ? ` id="note-${esc(id)}"` : ''}${ordered && n.num != null ? ` value="${n.num}"` : ''}>${md(n.text)}${n.children.length ? listHtml(n.children, sec, false) : ''}</li>`
  }).join('')}</${tag}>`
}
const noteId = text => plain(text).match(/^Note (\d+[a-z]?)\b/)?.[1]
function block(b, si, bi, sec) {
  switch (b.type) {
    case 'table': {
      // older 9-column Part 2 tables are drawn in the new layout too (app only)
      const t = cmpTable(b) ?? (sec.kind === 'part2' ? legacyTable(b) : null)
      return t ? cmpGrid(t, b, si, bi) : grid(b, si, bi)
    }
    case 'h': return `<h4 class="fe-sub">${md(b.text)}</h4>`
    case 'quote': return `<blockquote class="fe-quote">${md(b.text).replace(/\n/g, '<br>')}</blockquote>`
    case 'code': return `<pre class="fe-code">${esc(b.text)}</pre>`
    case 'list': return listHtml(listTree(b), sec, true)
    default: {
      const n = sec.kind === 'notes' ? noteId(b.text) : null
      return `<p class="fe-p"${n ? ` id="note-${esc(n)}"` : ''}>${md(b.text)}</p>`
    }
  }
}
function section(sec, si, issues) {
  const mine = issues.filter(x => x.section === sec)
  const counts = FLAGGED.map(t => [t, mine.filter(x => x.tone === t).length]).filter(([, n]) => n)
  const title = SECTION_TITLE[sec.kind] || sec.heading.replace(/\*\*/g, '')
  const key = `${state.evalId}:${si}`
  const open = state.secOpen.has(key) ? state.secOpen.get(key) : !FOLDED.includes(sec.kind)
  return `
    <details class="fe-sec k-${sec.kind}" data-sec="${si}"${open ? ' open' : ''}>
      <summary><h2>${md(title, { notes: false })}</h2>
        ${counts.map(([t, n]) => `<span class="tchip t-${t}">${n} ${TONE_LABEL[t]}</span>`).join('')}
        <span class="fe-chev">${icon('right', 18)}</span></summary>
      <div class="fe-body">${sec.blocks.map((b, bi) => block(b, si, bi, sec)).join('') || '<p class="fe-p muted">Empty section.</p>'}</div>
    </details>`
}

// ── The station line ──
function tracker(r) {
  const ro = readOnly()
  const fromFile = k => r.fromFile.has(k === 'decision' ? 'outcome' : COLUMN[k])
  const st = r.stations.map(s => {
    const tip = s.state === 'now'
      ? s.days != null ? `At ${s.label} ${s.days} d · since ${fmtDate(s.since)}` : `${s.label}${s.result ? `: ${s.result}` : ''}${s.date ? ` · ${fmtDate(s.date)}` : ''}`
      : s.inferred || s.review ? `${s.label}: ${s.result} · ${s.basis}`
      : s.state === 'done' ? `${s.label}${s.days != null ? ` took ${s.days} d` : ''}${s.from && s.date ? ` · ${fmtDate(s.from)} → ${fmtDate(s.date)}` : s.date ? ` · ${fmtDate(s.date)}` : ''}${s.est ? ' (date estimated)' : ''}`
      : s.state === 'skipped' ? `${s.label}: not recorded` : `${s.label}: not reached yet`
    // While someone else has it, the current station's ring turns blue.
    const tone = s.tone + (s.state === 'now' && r.status === 'in_progress' ? ' holding' : '')
    const tag = ro ? 'div' : 'button'
    const locked = !ro && fromFile(s.key)
    const attrs = ro ? '' : ` type="button" data-menu="stage-${s.key}"${locked ? ' data-locked="1"' : ''}`
    const train = s.state === 'now' ? `<span class="train">${icon('train', 13)}${r.stages.outcome ? esc(s.result) : s.days != null ? `Here · ${s.days} d` : 'Here'}</span>` : ''
    return `<${tag} class="st ${s.state}${s.filled ? ' filled' : ''} t-${tone}" data-tip="${esc(locked ? `${tip} · ${FILE_LOCK}` : tip)}"${attrs}>${train}<span class="dot">${(s.state === 'done' || s.filled) && !(s.key === 'avl' && s.tone === 'grey') ? icon(s.tone === 'red' ? 'x' : 'check', 14) : ''}</span>
      <b>${esc(s.label)}${locked ? `<span class="st-lock" aria-label="Set in the comparison file">${icon('lock', 11)}</span>` : ''}</b><span class="res">${esc(s.result) || '&nbsp;'}</span><span class="when">${s.sub ? esc(s.sub) : s.inferred ? 'inferred' : s.date ? `${fmtDate(s.date)}${s.est ? '*' : ''}` : s.state === 'now' && s.since ? `since ${fmtDate(s.since)}` : '&nbsp;'}</span></${tag}>`
  }).join('')
  const h = r.holder
  const open = r.openRequests.filter(q => q.topic !== 'form')
  const holder = h.closed
    ? `<span class="who"><span class="av">${icon('check', 13)}</span>Closed: ${esc(STATUS[r.status].label)}</span><span class="what">${h.since ? `on ${fmtDate(h.since)}` : ''}</span>`
    : h.you
      ? `<span class="who"><span class="av">RD</span>With you</span><span class="what">${h.since ? `since ${fmtDate(h.since)} · ${daysBetween(h.since, todayIso())} d · ` : ''}${esc(r.nextAction || r.nextStep || '')}</span>`
      : `<span class="who"><span class="av">${esc(h.who.slice(0, 2).toUpperCase())}</span>With ${esc(h.who)}</span><span class="what">since ${fmtDate(h.since)} · ${daysBetween(h.since, todayIso())} d${h.what.length ? ` · ${esc(h.what.join('; '))}` : ''}</span>`
  return `
    <section class="tracker" aria-label="Where this evaluation is">
      <div class="line">${st}</div>
      <div class="holder">${holder}
        ${ro ? '' : `<span class="holder-acts">${open.filter(q => q.source !== 'tracker').map(q => `<button class="btn soft small" data-act="received" data-id="${q.id}" title="${esc(q.what || '')}">Mark received${open.length > 1 ? ` · ${fmtDate(q.event_date)}` : ''}</button>`).join('')}
          <button class="btn soft small" data-act="add-entry">${icon('plus', 14)} Add entry</button></span>`}
      </div>
    </section>`
}

// Menu for one station: its values and Clear, or why it can't be changed here.
export function stageMenu(anchor, key) {
  const r = row()
  if (!r) return
  const k = key === 'decision' ? 'outcome' : key
  const title = k === 'outcome' ? 'Decision' : STAGES.find(s => s.key === k).label
  const dateItem = k === 'outcome' && r.stages.outcome ? `<hr><button type="button" class="menu-item" data-act="decision-date"><span class="menu-check"></span><span>Set decision date…<small>${r.stageDates.outcome?.date ? `Now ${fmtDate(r.stageDates.outcome.date)}${r.stageDates.outcome.est ? ' (estimated)' : ''}` : 'Not dated yet'}</small></span></button>` : ''
  if (anchor.dataset.locked) return openMenu(anchor, [], { html: `<p class="menu-head">${esc(title)}</p><p class="menu-text lock-line">${icon('lock', 13)}<span>${FILE_LOCK}</span></p><p class="menu-text sub">The app takes it from the tracker block on the next scan.</p>${dateItem}` })
  const values = k === 'outcome' ? OUTCOMES : STAGES.find(s => s.key === k).values
  const cur = r.stages[k]
  const warn = k === 'outcome' && r.stages.qc !== 'approved' ? 'Approved before the QC sample: say why in the timeline.' : k === 'docs' && r.stages.coa !== 'pass' ? 'Docs usually wait until the CoA passes.' : null
  openMenu(anchor, [
    { head: title },
    ...values.map(([v, l]) => ({ label: l, act: 'set-stage', id: k, value: String(v), on: cur === v })),
    ...(cur != null ? [{ sep: true }, { label: 'Clear', act: 'set-stage', id: k, value: '' }] : []),
    ...(warn ? [{ sep: true }, { head: warn }] : []),
    ...(k === 'outcome' && cur != null ? [{ sep: true }, { label: 'Set decision date…', act: 'decision-date', hint: r.stageDates.outcome?.date ? `Now ${fmtDate(r.stageDates.outcome.date)}${r.stageDates.outcome.est ? ' (estimated)' : ''}` : 'Not dated yet' }] : []),
  ])
}

// ── Header ──
function header(r) {
  const f = facts(state.docs[r.id]?.body)
  const products = productNames(r.products)
  const ro = readOnly()
  const back = state.backHash || (ro ? `#/v/${state.viewToken}/evaluations` : '#/evaluations')
  return `
    <div class="ev-top">
      <a class="pill" href="${back}">${icon('left', 16)}<span>${/overview|^#\/?$|\/v\/[^/]+$/.test(back) ? 'Overview' : 'Evaluations'}</span></a>
      <div class="ev-actions">
        ${isDesktop() && r.fileName ? `<button class="btn surface" data-act="eval-file">${icon('file', 15)} Open file</button>` : ''}
        ${ro ? `<button class="btn surface" data-act="copy-here">${icon('link', 15)} Copy link</button>`
          : `<button class="btn surface" data-menu="handoff">${icon('send', 15)} Hand off ${icon('chevDown', 14)}</button>`}
      </div>
    </div>
    <header class="evh">
      ${r.itemCode ? `<p class="eyebrow">Item ${esc(r.itemCode)}${r.kind ? ` · ${r.kind === 'api' ? 'API' : 'Excipient'}` : ''}</p>` : ''}
      <div class="evh-title"><h1>${esc(r.materialName)}${r.grade ? ` <span class="evh-grade">${esc(r.grade)}</span>` : ''}</h1>${pill(r, 'big')}</div>
      <div class="evh-meta">
        <span class="evh-maker">${r.manufacturer ? esc(r.manufacturer) : 'Manufacturer not set'}</span>
        ${r.supplier ? `<span>via ${esc(r.supplier)}</span>` : ''}
        ${f.price ? `<span>฿${esc(f.price)} / kg</span>` : ''}
        ${r.rev != null ? `<span>R.${r.rev} · ${fmtDate(r.revDate)}</span>` : ''}
        ${products.length ? `<span class="chips">${products.map(p => `<button type="button" class="chip-tag chip-btn" data-act="product" data-value="${esc(p)}" title="Formula and every evaluation for ${esc(p)}">${esc(p)}</button>`).join('')}</span>` : ''}
      </div>
    </header>`
}

export function handoffMenu(anchor) {
  const link = viewLink(state.evalId)
  openMenu(anchor, [
    { label: 'Copy new chat prompt', act: 'copy-prompt', id: state.evalId, hint: 'The /rm-eval-handoff starter, filled in' },
    { label: ui.showPu ? 'Hide PU message' : 'Write PU message', act: 'toggle-pu', hint: 'Thai, golden form, ready to copy' },
    { label: 'Copy view link', act: 'copy-view-link', hint: link ? 'For managers: this page, view only' : 'Make the link in Settings first' },
    { sep: true },
    { label: 'One-page summary (PDF)', act: 'print-eval' },
  ], { align: 'right' })
}

// ── Summary ──
function summaryTab(r, doc) {
  const t = doc ? tally(doc) : null
  const issues = doc ? issuesOf(doc) : []
  const fullVerdict = doc?.sections.find(s => s.kind === 'verdict')?.blocks.find(b => b.type === 'p' || b.type === 'quote')?.text
  const verdict = fullVerdict || r.verdictLine
  const f = facts(state.docs[r.id]?.body)
  const ro = readOnly()
  const SUGGEST = { pass: 'CoA Pass', gap: 'CoA Missing', fail: 'CoA Fail', closed_ok: 'Decision Approved', closed_no: 'Decision Not approved' }
  const showPu = !ro && (ui.showPu || r.status === 'missing')
  const tile = (tone, n, label, jump) => `<button class="tile t-${tone}${n ? '' : ' zero'}" ${n && jump ? `data-act="jump" data-value="${jump}"` : 'disabled'}><b>${n}</b><span>${label}</span></button>`
  const firstOf = tone => issues.find(x => x.tone === tone)?.anchor
  return `
    <div class="sum">
      <div class="col">
        ${lookPanel(r)}
        ${verdict ? `<div class="verdict"><small>Verdict${r.rev != null ? ` · R.${r.rev}` : ''}</small>${md(verdict)}</div>` : `<div class="verdict muted">${r.fileName ? 'No verdict line in this file (older format, verdict only in the count table).' : 'No comparison file yet.'}</div>`}
        ${!ro && r.suggested ? `<div class="suggest">${icon('sparkle', 16)} The verdict line says <b>${esc(SUGGEST[r.suggested])}</b>. <button class="btn soft small" data-act="accept-suggest" data-value="${r.suggested}">Use it</button></div>` : ''}
        ${t ? `<div class="tiles">
          ${tile('fail', t.fail, 'Fail', firstOf('fail'))}${tile('missing', t.missing, 'Missing', firstOf('missing'))}${tile('confirm', t.confirm, 'Confirm', firstOf('confirm'))}${tile('pass', t.pass, 'Pass')}${tile('missing', t.docsMissing, 'Docs missing', issues.find(x => x.section.kind === 'docs')?.anchor)}
        </div>` : ''}
        ${issues.length ? `<div class="panel">
          <h3>Needs attention <span class="count">${issues.length}</span></h3>
          <div class="attn-list">${issues.slice(0, 8).map(x => `<button class="attn t-${x.tone}" data-act="jump" data-value="${x.anchor}">
            <span class="tchip t-${x.tone}">${TONE_LABEL[x.tone]}</span>
            <span class="attn-main"><b>${esc(x.label)}</b><span>${esc(x.text.length > 150 ? x.text.slice(0, 147) + '…' : x.text)}</span></span></button>`).join('')}</div>
          ${issues.length > 8 ? `<a class="more-link" href="${evalHash(r.id, 'comparison')}">All ${issues.length} in the Comparison tab</a>` : ''}
        </div>` : ''}
        ${showPu ? puPanel(r, doc) : ''}
      </div>
      <div class="col">
        ${factsPanel(r, f)}
        ${samplePanel(r)}
        ${r.openRequests.length ? `<div class="panel"><h3>Open requests</h3><ul class="asks">${r.openRequests.map(q => `<li class="t-${waitTone(q.days) === 'ok' ? 'blue' : waitTone(q.days)}"><i></i><span><b>${esc(q.what || 'Documents')}</b> · ${esc(q.party || 'PU')}, ${fmtDate(q.event_date)} · ${q.days} d${q.topic === 'form' ? ' · signed form only' : q.topic === 'sample' ? ' · sample' : ''}</span></li>`).join('')}</ul></div>` : ''}
      </div>
    </div>`
}

function puPanel(r, doc) {
  const msg = puMessage(r, { body: state.docs[r.id]?.body, doc, link: viewLink(r.id) })
  return `<div class="panel pu">
    <h3>PU message <span class="h3-acts"><button class="btn small dark" data-act="copy-pu">${icon('copy', 14)} Copy</button><button class="btn small cta" data-act="log-sent">Mark as sent</button></span></h3>
    <pre class="thai" id="pu-text">${esc(msg.text)}</pre>
    <p class="note">Built in the golden form from the stages and the file's flagged rows; trim it before sending. Mark as sent records the message${msg.asks.length ? ' and what it asks for (a sample as its own request)' : ''} with the LINE screenshot.</p>
  </div>`
}

// QC sample: requested from PU → received → sent to QC → result, days between.
// Shown once there's a sample, or once the CoA has passed and it's next.
function samplePanel(r) {
  const s = r.sample
  if (!s && !(r.stages.coa === 'pass' && !r.stages.outcome)) return ''
  const ro = readOnly()
  const steps = s?.steps || SAMPLE_STEPS.map(([key, label]) => ({ key, label, done: false }))
  const now = s ? s.now : 'requested'
  // An older mixed request ("GMP, MSDS, QC sample") that isn't tracked as a sample.
  const mixed = !s?.askId && r.openRequests.find(q => q.topic !== 'sample' && /sample|ตัวอย่าง/i.test(q.what || ''))
  const locked = r.fromFile.has('qc')
  const ACT = { requested: ['sample-ask', 'Ask PU for a sample'], received: ['sample-received', 'Sample received'], sent: ['sample-sent', 'Sent to QC'], result: locked ? null : ['sample-result', 'QC result'] }
  const act = !ro && now && !r.stages.outcome ? ACT[now] : null
  const RESULT = { approved: 'Approved', not_approved: 'Not approved' }
  return `<div class="panel sample-panel">
    <h3>QC sample ${s?.open && s.waitingDays != null ? `<span class="wait w-${waitTone(s.waitingDays)}">${s.waitingDays} d${s.holder ? ` · ${esc(s.holder === 'RD' ? 'you' : s.holder)}` : ''}</span>` : ''}${act ? `<button class="btn soft small h3-right" data-act="${act[0]}">${act[1]}</button>` : ''}</h3>
    <ol class="sample-steps">${steps.map(x => `<li class="${x.done ? 'done' : x.key === now ? 'now' : ''}${x.key === 'result' && x.value === 'not_approved' ? ' bad' : ''}">
      <i></i><b>${esc(x.label)}</b>
      <span>${x.date ? `${fmtDate(x.date)}${x.est ? '*' : ''}` : x.skipped ? '—' : x.done ? (x.value ? RESULT[x.value] : 'done') : '—'}</span>
      ${x.key === 'result' && x.value && x.date ? `<em>${RESULT[x.value]}</em>` : ''}
      ${x.days != null ? `<small>+${x.days} d</small>` : ''}</li>`).join('')}</ol>
    ${s?.steps[0]?.what ? `<p class="note">Asked: ${esc(s.steps[0].what)}</p>` : ''}
    ${s?.photo ? `<p class="note"><b>Sample received?</b> ${s.photo.count} photo${s.photo.count > 1 ? 's' : ''} dated ${fmtDate(s.photo.date)} ${s.photo.count > 1 ? 'are' : 'is'} in Sample\\, and the request is still open.${act?.[0] === 'sample-received' ? ' Mark it received with that date.' : ''}</p>` : ''}
    ${mixed ? `<p class="note">An open request mentions a sample (${esc(mixed.what)}, ${fmtDate(mixed.event_date)}) but isn't tracked as one. Use “Ask PU for a sample” with its date to track it.</p>` : ''}
    ${locked && !ro ? lockNote('QC result') : ''}
  </div>`
}

// Shown wherever the tracker block in the comparison file wins over the app.
const FILE_LOCK = 'Set in the comparison file, change it there.'
const lockNote = what => `<p class="note lock-note">${icon('lock', 13)} ${what ? `${esc(what)}: ` : ''}${FILE_LOCK}</p>`

const FIELDS = [['manufacturer', 'Manufacturer', 'manufacturer'], ['supplier', 'Supplier', 'supplier'], ['item_code', 'Item code', 'item_code'], ['next_action', 'Next action', 'next_action']]
function factsPanel(r, f) {
  const ro = readOnly()
  if (ui.editing && !ro) {
    const field = ([k, label, fileKey]) => {
      const file = r.fromFile.has(fileKey)
      const val = { candidate_name: r.candidate, manufacturer: r.manufacturer, supplier: r.supplier, item_code: r.itemCode, next_action: r.nextAction }[k]
      return `<label class="field">${label}<input name="${k}" value="${esc(val ?? '')}" ${file ? `disabled title="${FILE_LOCK}"` : ''}>${file ? lockNote() : ''}</label>`
    }
    return `<form class="panel fields" data-form="fields">
      <h3>Details</h3>
      ${FIELDS.map(field).join('')}
      <label class="field">Type
        <select name="kind" ${r.fromFile.has('kind') ? `disabled title="${FILE_LOCK}"` : ''}>${[['', 'Not set'], ['api', 'API'], ['excipient', 'Excipient']].map(([v, l]) => `<option value="${v}"${(r.kind || '') === v ? ' selected' : ''}>${l}</option>`).join('')}</select>${r.fromFile.has('kind') ? lockNote() : ''}</label>
      <label class="field">Notes (shown in the status list)<textarea name="notes" rows="3">${esc(r.raw.notes || '')}</textarea></label>
      <div class="row-end"><button type="button" class="btn ghost small" data-act="edit-facts">Cancel</button><button class="btn primary small" type="submit">Save</button></div>
    </form>`
  }
  const dl = [
    ['Manufacturer', r.manufacturer], ['Supplier', r.supplier], ['Price', f.price ? `฿${f.price} / kg` : null],
    ['Item code', r.itemCode], ['Type', r.kind ? (r.kind === 'api' ? 'API' : 'Excipient') : null],
    ['Reference', f.opLine ? (f.opLine.length > 140 ? f.opLine.slice(0, 137) + '…' : f.opLine) : null],
    ['CoA cites', f.candEdition], ['Used in', productNames(r.products).join(', ') || null],
    ...r.expiries.map(x => [`${x.doc} valid to`, x.date ? `${fmtDate(x.date)}${x.days <= 60 ? ` · ${expiryWord(x.days)}` : ''}` : `${x.raw} (not a date)`]),
    ['Next', r.nextAction || r.nextStep], ['Notes', r.raw.notes], ['File', r.fileName ? `R.${r.rev} · ${fmtDate(r.revDate)}` : null],
  ].filter(([, v]) => v)
  return `<div class="panel">
    <h3>Facts ${ro ? '' : `<button class="btn ghost small h3-right" data-act="edit-facts">Edit</button>`}</h3>
    <dl class="facts">${dl.map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join('')}</dl>
  </div>`
}

// ── Comparison ──
function comparisonTab(r, doc) {
  const entry = state.docs[r.id]
  if (!doc) return emptyDoc(r, entry)
  const issues = issuesOf(doc)
  return `
    <div class="cmp-bar">
      <div class="seg" role="group" aria-label="Rows">
        <button type="button" class="${state.prefs.issuesOnly ? '' : 'on'}" data-act="issues-only" data-value="0">All rows</button>
        <button type="button" class="${state.prefs.issuesOnly ? 'on' : ''}" data-act="issues-only" data-value="1">Flagged only</button>
      </div>
      <span class="note">${esc(r.fileName || '')} · scanned ${entry.at ? fmtDate(entry.at.slice(0, 10)) : ''}. Rows are marked from the Verdict or Status column; amber cells say a result was not reported.</span>
    </div>
    <div class="fe-sections">${doc.sections.map((s, si) => section(s, si, issues)).join('')}</div>`
}
function emptyDoc(r, entry) {
  if (!entry) return `<div class="fe-empty">${icon('sync', 18)} Loading the comparison file…</div>`
  if (entry.error) return `<div class="fe-empty"><b>The comparison file couldn't be loaded.</b><p>${esc(entry.error)}</p></div>`
  return `<div class="fe-empty"><b>No comparison file scanned for this evaluation yet.</b><p>${r.fileName ? 'Run a scan (desktop Re-scan or the 08:30 task) to load it.' : 'The documents are in, but nobody has written the comparison file.'}</p></div>`
}

// ── Timeline ──
const STAGE_WORD = { pass: 'Pass', gap: 'Missing', fail: 'Fail', approved: 'Approved', not_approved: 'Not approved', closed: 'Closed', true: 'Listed', false: 'Not listed' }
function timelineTab(r) {
  const ro = readOnly()
  const evs = r.events.slice().reverse()
  const k = ui.addKind
  const form = ui.adding && !ro ? `<form class="add-event panel" data-form="event">
    <div class="choice">${Object.entries(EVENT_KINDS).filter(([x]) => x !== 'stage').map(([x, v]) => `<label class="choice-item"><input type="radio" name="kind" value="${x}" ${k === x ? 'checked' : ''}><span>${icon(v.icon, 14)} ${v.label}</span></label>`).join('')}</div>
    <div class="field-row">
      <label class="field" style="flex:0 0 170px">Date${dmyInput('event_date', todayIso())}</label>
      <label class="field">${k === 'message_sent' ? 'To' : k === 'docs_received' ? 'From' : 'Who'}<input name="party" placeholder="${k === 'docs_received' ? 'PU, supplier…' : 'PU, K. Am, QA manager…'}"></label>
      <label class="field">${k === 'verdict' ? 'Verdict' : 'Documents'}<input name="what" placeholder="${k === 'verdict' ? 'Missing: GMP certificate' : 'GMP, MSDS, 50 g sample'}"></label>
    </div>
    <label class="field">${k === 'message_sent' ? 'What was said' : 'Note'}<textarea name="note" rows="2"></textarea></label>
    ${k === 'docs_requested' ? `<label class="check-line"><input type="checkbox" name="topic_form"> Paperwork only (a signed form): doesn't move it to In progress</label>
      <label class="check-line"><input type="checkbox" name="topic_sample"> QC sample (the sample tracker follows it; To "QC" = sent to QC for testing)</label>` : ''}
    <div class="drop-zone">${ui.pending.map((p, i) => `<span class="pend"><img src="${esc(p.url)}" alt=""><button type="button" class="icon-btn small" data-act="unpend" data-value="${i}" aria-label="Remove image">${icon('x', 13)}</button></span>`).join('')}
      <button type="button" class="btn ghost small" data-act="pick-img">${icon('image', 15)} Add images</button><span class="muted small">or paste (Ctrl+V) or drop a screenshot here</span></div>
    ${k === 'docs_received' && r.openRequests.length ? `<label class="check-line"><input type="checkbox" name="close" checked> Close the ${r.openRequests.length} open request${r.openRequests.length > 1 ? 's' : ''}</label>` : ''}
    <div class="row-end"><button class="btn ghost small" type="button" data-act="add-entry">Cancel</button><button class="btn primary small" type="submit">Add to timeline</button></div>
  </form>` : ''
  const thumbs = ev => {
    const list = evidenceOf(ev.id)
    return list.length ? `<div class="ev-imgs">${list.map(x => `<button class="ev-thumb" data-act="view-img" data-id="${x.id}" title="${esc(x.file_name || 'Evidence image')}">${ui.urls[x.path] ? `<img src="${esc(ui.urls[x.path])}" alt="">` : icon('image', 16)}</button>`).join('')}</div>` : ''
  }
  const item = ev => {
    if (ev.kind === 'stage') {
      const label = STATIONS.find(([s]) => s === (ev.what === 'outcome' ? 'decision' : ev.what))?.[1] ?? ev.what
      return `<li class="tl-item stage"><span class="d">${fmtDate(ev.event_date)}${ev.estimated ? '*' : ''}</span><span class="k"><i></i></span>
        <div class="b"><small>Stage · ${esc(label)} → ${esc(ev.note == null ? 'cleared' : STAGE_WORD[ev.note] ?? ev.note)}${ev.estimated ? ' · date estimated' : ''}</small></div></li>`
    }
    const q = r.openRequests.find(x => x.id === ev.id)
    return `<li class="tl-item k-${ev.kind}"${ro || ev.source === 'tracker' ? '' : ` data-ev="${ev.id}"`}><span class="d">${fmtDate(ev.event_date)}</span><span class="k"><i></i></span>
      <div class="b">
        <div class="ev-head"><b>${EVENT_KINDS[ev.kind].label}</b>${ev.party ? `<span>· ${esc(ev.party)}</span>` : ''}<span class="src">${ev.source}</span>
          ${ev.topic === 'form' ? '<span class="tag form">Form</span>' : ev.topic === 'sample' ? '<span class="tag sample">Sample</span>' : ''}
          ${ev.kind === 'docs_requested' ? ev.closed_on ? `<span class="tag ok">Received ${fmtDate(ev.closed_on)}</span>` : `<span class="wait w-${waitTone(q?.days)}">Open · ${q?.days ?? 0} d</span>` : ''}</div>
        ${ev.what ? `<div class="ev-what">${esc(ev.what)}</div>` : ''}
        ${ev.note ? `<div class="ev-note">${esc(ev.note)}</div>` : ''}
        ${thumbs(ev)}
      </div>
      ${ro || ev.source === 'tracker' ? '' : `<div class="ev-acts">
        <button class="icon-btn small" data-act="attach" data-id="${ev.id}" aria-label="Add images" title="Add evidence images (or drop them on this entry)">${icon('image', 15)}</button>
        ${ev.kind === 'docs_requested' && !ev.closed_on ? `<button class="btn soft small" data-act="received" data-id="${ev.id}">Received</button>` : ''}
        ${ev.source !== 'scan' ? `<button class="icon-btn small" data-act="del-ev" data-id="${ev.id}" aria-label="Delete">${icon('trash', 15)}</button>` : ''}
      </div>`}
    </li>`
  }
  return `
    ${ro || ui.adding ? '' : `<div class="tl-bar"><button class="btn soft small" data-act="add-entry">${icon('plus', 14)} Add entry</button><span class="note">Stage changes land here as you make them. Dates marked * are estimated from older entries. Drop screenshots on an entry to attach them.</span></div>`}
    ${form}
    <ol class="tl panel">${evs.length ? evs.map(item).join('') : '<li class="empty">Nothing logged yet.</li>'}</ol>
    <input type="file" accept="image/*" multiple hidden data-file>`
}

// ── Documents ──
function documentsTab(r) {
  const files = filesOf(r)
  const canShow = f => isDesktop() || !!f.path
  const pick = files.find(f => f.id === ui.file) || files.find(canShow) || files[0]
  let viewer
  if (!pick) viewer = `<div class="fe-empty"><b>No documents recorded for this evaluation.</b><p>The scan lists what's in its Document\\YYMMDD\\ folders.</p></div>`
  else if (!canShow(pick)) viewer = `<div class="fe-empty"><b>${esc(pick.name)}</b><p>This file is only on the work PC. The scan uploads each candidate's latest Selection Form and CoA; older documents stay in the folder.</p></div>`
  else {
    if (linkStale(ui.fileSrc[pick.path])) delete ui.fileSrc[pick.path]
    const src = isDesktop() ? `vetted-file://doc/${encodeURIComponent(pick.rel)}` : ui.fileSrc[pick.path]
    if (!src && !isDesktop()) loadFileSrc(pick.path, pick.mtime)
    viewer = src ? `<div class="pdf-wrap"><p class="pdf-loading">${icon('sync', 16)} Opening ${esc(pick.name.replace(/^\d{6}\s+/, ''))}…</p><iframe class="pdf-frame" src="${esc(src)}" title="${esc(pick.name)}"></iframe></div>` : `<div class="fe-empty">${icon('sync', 18)} Loading ${esc(pick.name)}…</div>`
  }
  const byDate = {}
  for (const f of files) (byDate[f.doc_date || ''] ||= []).push(f)
  return `
    <div class="viewer">
      <div class="files panel">
        ${files.length ? Object.entries(byDate).map(([d, list]) => `<p class="files-date">${d ? fmtDate(d) : 'Undated'}</p>${list.map(f => `
          <button class="file${f === pick ? ' on' : ''}${canShow(f) ? '' : ' off'}" data-act="pick-file" data-id="${f.id}" title="${esc(f.name)}">
            <b>${esc(f.name.replace(/^\d{6}\s+/, ''))}</b><span>${f.size ? `${(f.size / 1048576).toFixed(1)} MB` : ''}${isDesktop() ? '' : f.path ? ' · online' : ' · work PC only'}</span></button>`).join('')}`).join('')
          : '<p class="empty">No documents.</p>'}
        ${r.fileName ? `<p class="files-date">Comparison</p><a class="file" href="${evalHash(r.id, 'comparison')}"><b>R.${r.rev} · ${fmtDate(r.revDate)}</b><span>Open in the Comparison tab</span></a>` : ''}
      </div>
      <div class="pdf">${viewer}</div>
    </div>`
}
async function loadFileSrc(path, ver) {
  if (path in ui.fileSrc) return
  ui.fileSrc[path] = null
  try { ui.fileSrc[path] = await fileUrl(path, ver); hooks.render() } catch (e) { toast(e.message) }
}

// Signed links for evidence thumbnails not loaded yet.
// A link that failed or came back empty is dropped from the cache so the next render asks again
// (capped at 3 tries per image so a missing file cannot loop).
const urlTries = {}
async function loadUrls(r) {
  for (const p in ui.urls) if (ui.urls[p] && linkStale(ui.urls[p])) delete ui.urls[p]
  const need = r.events.flatMap(ev => evidenceOf(ev.id)).map(x => x.path).filter(p => !(p in ui.urls) && (urlTries[p] || 0) < 3)
  if (!need.length) return
  need.forEach(p => { ui.urls[p] = ''; urlTries[p] = (urlTries[p] || 0) + 1 })
  let got = {}
  try { got = (await evidenceUrls(need)) || {} } catch (err) { toast(err.message) }
  need.forEach(p => { if (got[p]) { ui.urls[p] = got[p] } else delete ui.urls[p] })
  if (Object.keys(got).length) hooks.render()
}

export function renderEvaluation() {
  const r = row()
  if (!r) return `<div class="fe-empty"><p>This evaluation isn't in the list any more.</p><a class="btn soft" href="#/evaluations">${icon('left', 16)} Evaluations</a></div>`
  resetPage(r.id)
  if (state.openPu) { ui.showPu = true; state.openPu = false }
  const doc = docFor(r.id)
  const t = doc ? tally(doc) : null
  const nFiles = filesOf(r).length
  const counts = { comparison: t ? t.fail + t.missing + t.confirm + t.pass : null, timeline: r.events.length, documents: nFiles || null }
  const tab = TAB_IDS.includes(state.tab) ? state.tab : 'summary'
  if (tab === 'timeline') loadUrls(r)
  const body = { summary: () => summaryTab(r, doc), comparison: () => comparisonTab(r, doc), timeline: () => timelineTab(r), documents: () => documentsTab(r) }[tab]()
  const pre = state.viewToken ? `#/v/${state.viewToken}` : ''
  return `
    ${header(r)}
    ${tracker(r)}
    <nav class="tabs" aria-label="Sections">${TABS.map(([k, l]) => `<a class="tab${tab === k ? ' on' : ''}" href="${pre}${evalHash(r.id, k)}">${l}${counts[k] ? ` <small>${counts[k]}</small>` : ''}</a>`).join('')}</nav>
    <div class="tab-body">${body}</div>`
}

// ── Actions (main.js passes data-act clicks here first) ──
const imagesOf = items => [...items].map(x => x.kind === 'file' ? x.getAsFile() : x).filter(f => f?.type?.startsWith('image/'))

// The entry's images one at a time: scroll to zoom, drag to move, ← → between them.
function viewImage(img) {
  if (!ui.urls[img.path]) return
  const list = evidenceOf(img.event_id)
  let i = Math.max(0, list.findIndex(x => x.id === img.id))
  const many = list.length > 1
  const m = openModal(`
    <div class="lightbox">
      <div class="lb-stage" data-stage>
        <img data-img alt="">
        ${many ? `<button type="button" class="lb-nav prev" data-step="-1" aria-label="Previous image">${icon('left', 20)}</button>
          <button type="button" class="lb-nav next" data-step="1" aria-label="Next image">${icon('left', 20)}</button>` : ''}
        <div class="lb-zoom"><button type="button" data-zoom="0.66" aria-label="Zoom out">−</button><button type="button" data-zoom="0" aria-label="Fit">Fit</button><button type="button" data-zoom="1.5" aria-label="Zoom in">+</button></div>
      </div>
      <div class="row-end lb-foot"><span class="muted small clip"><b data-count></b> <span data-name></span></span>
        ${readOnly() ? '' : `<button class="btn ghost small" data-add>${icon('image', 15)} Add images</button>
          <button class="btn ghost small" data-del>${icon('trash', 15)} Delete</button>`}
        <button class="btn primary small" data-close>Close</button></div>
      <p class="lb-hint muted small">Scroll or pinch to zoom · drag to move · double-click to fit${many ? ' · ← → for the next image' : ''}</p>
    </div>`, { wide: true, onClose: () => document.removeEventListener('keydown', onKey, true) })
  m.el.classList.add('lb-modal')
  const el = m.el, imgEl = el.querySelector('[data-img]')
  const z = zoomable(el.querySelector('[data-stage]'), imgEl)
  const show = () => {
    const cur = list[i]
    imgEl.src = ui.urls[cur.path] || ''
    imgEl.alt = cur.file_name || 'Evidence image'
    el.querySelector('[data-count]').textContent = many ? `${i + 1} / ${list.length}` : ''
    el.querySelector('[data-name]').textContent = cur.file_name || ''
    z.reset()
  }
  const step = d => { if (many) { i = (i + d + list.length) % list.length; show() } }
  function onKey(e) {
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') { e.preventDefault(); e.stopPropagation(); step(e.key === 'ArrowLeft' ? -1 : 1) }
    else if (e.key === '+' || e.key === '=') z.zoomBy(1.5)
    else if (e.key === '-') z.zoomBy(0.66)
    else if (e.key === '0') z.reset()
  }
  document.addEventListener('keydown', onKey, true)
  el.addEventListener('click', e => {
    const s = e.target.closest('[data-step]'); if (s) return step(+s.dataset.step)
    const zb = e.target.closest('[data-zoom]'); if (zb) return +zb.dataset.zoom ? z.zoomBy(+zb.dataset.zoom) : z.reset()
  })
  // Buttons on the image shouldn't start a drag or a double-click zoom.
  el.querySelectorAll('.lb-nav, .lb-zoom').forEach(b => { b.addEventListener('pointerdown', e => e.stopPropagation()); b.addEventListener('dblclick', e => e.stopPropagation()) })
  el.querySelector('[data-add]')?.addEventListener('click', () => { m.close(); ui.attachTo = img.event_id; document.querySelector('[data-file]')?.click() })
  el.querySelector('[data-del]')?.addEventListener('click', async () => { const cur = list[i]; m.close(); try { await deleteImage(cur) } catch (err) { toast(err.message) } })
  show()
}

const promptFor = r => chatPrompt(r, {
  body: state.docs[r.id]?.body, root: state.prefs.root || DEFAULT_ROOT,
  siblings: state.rows.filter(x => x.material.id === r.material.id).map(x => ({ ...x, statusLabel: STATUS[x.status].label })),
})
export const copyPromptFor = r => copyText(promptFor(r), 'Chat prompt copied')

export async function evalAction(act, el) {
  const r = row()
  if (!r) return false
  switch (act) {
    case 'set-stage': {
      closeMenu()
      const k = el.dataset.id
      const raw = el.dataset.value
      const v = raw === '' ? null : raw === 'true' ? true : raw === 'false' ? false : raw
      const word = v == null ? 'cleared' : (k === 'outcome' ? OUTCOMES : STAGES.find(s => s.key === k).values).find(([x]) => String(x) === raw)?.[1]
      await setStage(r, k, v, `${k === 'outcome' ? 'Decision' : STAGES.find(s => s.key === k).label}: ${word}`)
      return true
    }
    case 'accept-suggest':
      for (const [k, v] of Object.entries(stampToStages(el.dataset.value))) await setStage(r, k, v, `${k === 'outcome' ? 'Decision' : 'CoA'} set from the verdict line`)
      return true
    case 'edit-facts': ui.editing = !ui.editing; hooks.render(); return true
    case 'toggle-pu':
      closeMenu()
      ui.showPu = !ui.showPu
      if (state.tab !== 'summary') location.hash = evalHash(r.id)
      else hooks.render()
      setTimeout(() => document.querySelector('.panel.pu')?.scrollIntoView({ block: 'center' }), 80)
      return true
    case 'copy-pu': copyText(document.getElementById('pu-text')?.textContent || '', 'PU message copied'); return true
    case 'log-sent': {
      const msg = puMessage(r, { body: state.docs[r.id]?.body, doc: docFor(r.id) })
      sentDialog({
        title: 'Mark the PU message as sent',
        sub: `Logs “Message sent” to PU${msg.asks.length ? ` and what it asks for (${esc(msg.asks.join('; '))}), a sample as its own request` : ''}, with the screenshot. Ctrl+Z undoes it.`,
        onSubmit: async ({ date, files }) => {
          const ev = await logSent(r, { message: msg.summary, asks: msg.asks, date, files })
          ui.pasteTo = files.length ? null : ev.id
          ui.showPu = false
          hooks.render()
          toast(files.length ? 'Logged as sent with the screenshot' : 'Logged as sent. Paste the LINE screenshot now (Ctrl+V) to attach it.')
        },
      })
      return true
    }
    case 'decision-date': {
      closeMenu()
      if (el.dataset.value) { await setDecisionDate(r, el.dataset.value); return true }
      const form = signedFormFor(filesOf(r), r.stages.outcome)
      const cur = r.stageDates.outcome
      formDialog({
        title: 'Decision date',
        sub: `${esc(STATUS[r.status].label)}, now ${cur?.date ? `${fmtDate(cur.date)}${cur.est ? ' (estimated)' : ''}` : 'not dated'}.${form ? ` Signed form in the ${fmtDate(form.doc_date)} Document folder.` : ''}`,
        fields: dateField('date', 'Decided on', form?.doc_date || cur?.date || todayIso()),
        submit: 'Save',
        onSubmit: fd => setDecisionDate(r, fd.get('date')),
      })
      return true
    }
    case 'sample-ask':
      formDialog({
        title: 'Ask PU for a QC sample', sub: 'Logged as its own request, so the sample tracker can follow it.',
        fields: `${dateField('date', 'Asked on')}
          <label class="field">What was asked<input name="what" value="ตัวอย่างสำหรับ QC พร้อม CoA ของ lot ที่ส่งตัวอย่าง" required></label>
          <label class="field">To<input name="party" value="PU"></label>`,
        submit: 'Log the request',
        onSubmit: async fd => { await addEntry(r, { kind: 'docs_requested', event_date: fd.get('date'), what: fd.get('what').trim(), party: fd.get('party').trim() || 'PU', note: null, topic: 'sample' }); toast('Sample request logged') },
      })
      return true
    case 'sample-received':
      formDialog({
        title: 'Sample received', sub: r.sample?.steps[0]?.date ? `Asked ${fmtDate(r.sample.steps[0].date)}.` : '',
        fields: r.sample?.photo ? dateField('date', 'Received on', r.sample.photo.date) : dateField('date', 'Received on'), submit: 'Save',
        onSubmit: fd => setReceived(r.sample.askId, true, fd.get('date')),
      })
      return true
    case 'sample-sent':
      formDialog({
        title: 'Sample sent to QC', sub: 'Logged as a sample request to QC; the QC result closes it.',
        fields: `${dateField('date', 'Sent on')}<label class="field">What<input name="what" value="QC analysis request (FR-PR-PC-006)"></label>`,
        submit: 'Log it',
        onSubmit: async fd => { await addEntry(r, { kind: 'docs_requested', event_date: fd.get('date'), what: fd.get('what').trim() || null, party: 'QC', note: null, topic: 'sample' }); toast('Sent to QC logged') },
      })
      return true
    case 'sample-result':
      formDialog({
        title: 'QC sample result', sub: 'Sets the QC sample stage, dated, and closes the request to QC.',
        fields: `${dateField('date', 'Result on')}
          <div class="choice">${[['approved', 'Approved'], ['not_approved', 'Not approved']].map(([v, l], i) => `<label class="choice-item"><input type="radio" name="value" value="${v}"${i ? '' : ' checked'}><span>${l}</span></label>`).join('')}</div>`,
        submit: 'Save',
        onSubmit: fd => setQcResult(r, fd.get('value'), fd.get('date')),
      })
      return true
    case 'copy-prompt': closeMenu(); copyPromptFor(r); return true
    case 'copy-view-link': {
      closeMenu()
      const link = viewLink(r.id)
      if (!link) toast('No view link yet: make one in Settings')
      else copyText(link, 'View link copied')
      return true
    }
    case 'copy-here': copyText(location.href, 'Link copied'); return true
    case 'print-eval': closeMenu(); printEvaluation(r, docFor(r.id), facts(state.docs[r.id]?.body)); return true
    case 'add-entry':
      ui.adding = !ui.adding
      if (!ui.adding) { ui.pending.forEach(p => URL.revokeObjectURL(p.url)); ui.pending = [] }
      if (ui.adding && state.tab !== 'timeline') location.hash = evalHash(r.id, 'timeline')
      else hooks.render()
      return true
    case 'pick-img': ui.attachTo = null; document.querySelector('[data-file]')?.click(); return true
    case 'attach': ui.attachTo = el.dataset.id; document.querySelector('[data-file]')?.click(); return true
    case 'unpend': URL.revokeObjectURL(ui.pending[+el.dataset.value].url); ui.pending.splice(+el.dataset.value, 1); hooks.render(); return true
    case 'view-img': { const img = (state.data.evidence || []).find(x => x.id === el.dataset.id); if (img) viewImage(img); return true }
    case 'del-ev': {
      const ev = state.data.events.find(x => x.id === el.dataset.id)
      const n = evidenceOf(ev.id).length
      if (!await confirmBox(n ? `Delete this entry and its ${n} image${n > 1 ? 's' : ''}? Ctrl+Z brings it back.` : 'Delete this entry? Ctrl+Z brings it back.')) return true
      await deleteEntry(ev)
      return true
    }
    case 'pick-file': ui.file = el.dataset.id; hooks.render(); return true
    case 'eval-file': window.electronAPI?.openPath({ root: state.prefs.root, rel: `${r.folder}/${r.fileName}` }); return true
  }
  return false
}

export async function evalChange(e) {
  if (state.view !== 'evaluation') return
  if (e.target.name === 'kind' && e.target.closest('[data-form="event"]')) { ui.addKind = e.target.value; hooks.render(); return }
  if (!e.target.matches('[data-file]')) return
  const files = imagesOf(e.target.files)
  e.target.value = ''
  if (!files.length) return
  const ev = ui.attachTo && state.data.events.find(x => x.id === ui.attachTo)
  if (!ev) { ui.pending.push(...files.map(f => ({ file: f, url: URL.createObjectURL(f) }))); hooks.render(); return }
  try { await addImages(ev, files) } catch (err) { toast(err.message) }
}

export async function evalSubmit(e) {
  const r = row()
  if (!r) return
  e.preventDefault()
  const fd = new FormData(e.target)
  const btn = e.target.querySelector('[type=submit]')
  btn.disabled = true
  try {
    if (e.target.dataset.form === 'fields') {
      const patch = {}
      for (const k of ['candidate_name', 'manufacturer', 'supplier', 'item_code', 'next_action', 'notes']) if (fd.has(k)) patch[k] = fd.get(k).trim() || null
      ui.editing = false
      await saveFields(r, patch, fd.has('kind') ? fd.get('kind') || null : undefined)
    } else {
      const kind = fd.get('kind')
      const files = ui.pending.map(p => p.file)
      const close = kind === 'docs_received' && fd.get('close') ? r.openRequests.map(q => q.id) : []
      ui.adding = false
      await addEntry(r, { kind, event_date: fd.get('event_date'), what: fd.get('what').trim() || null, party: fd.get('party').trim() || null, note: fd.get('note').trim() || null, topic: kind !== 'docs_requested' ? null : fd.get('topic_form') ? 'form' : fd.get('topic_sample') ? 'sample' : null }, files, close)
      ui.pending.forEach(p => URL.revokeObjectURL(p.url))
      ui.pending = []
      toast(`${EVENT_KINDS[kind].label} logged`)
    }
  } catch (err) { toast(err.message); btn.disabled = false }
}

// A pasted screenshot goes to the entry being added, or to the request just logged as sent.
export async function evalPaste(e) {
  if (readOnly() || state.view !== 'evaluation') return
  const files = imagesOf(e.clipboardData?.items || [])
  if (!files.length) return
  if (ui.adding) { e.preventDefault(); ui.pending.push(...files.map(f => ({ file: f, url: URL.createObjectURL(f) }))); hooks.render(); return }
  // Stays on that entry, so a second and third screenshot can follow.
  const ev = ui.pasteTo && state.data.events.find(x => x.id === ui.pasteTo)
  if (ev) { e.preventDefault(); try { await addImages(ev, files); toast(`${files.length > 1 ? `${files.length} images` : 'Image'} added · paste again to add more`) } catch (err) { toast(err.message) } }
}
export function evalDrop(e) {
  if (readOnly() || state.view !== 'evaluation') return false
  document.querySelectorAll('.tl-item.drop-on').forEach(x => x.classList.remove('drop-on'))
  if (!ui.adding || !e.target.closest('.add-event')) {
    // Images dropped on a timeline entry are attached to it.
    const li = e.target.closest?.('.tl-item[data-ev]')
    const ev = li && state.data.events.find(x => x.id === li.dataset.ev)
    if (!ev) return false
    e.preventDefault()
    const files = imagesOf(e.dataTransfer?.files || [])
    if (files.length) addImages(ev, files).catch(err => toast(err.message))
    else toast('Only images can be attached')
    return true
  }
  e.preventDefault()
  const files = imagesOf(e.dataTransfer?.files || [])
  if (files.length) { ui.pending.push(...files.map(f => ({ file: f, url: URL.createObjectURL(f) }))); hooks.render() }
  return true
}
