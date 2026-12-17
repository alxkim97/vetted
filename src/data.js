import { createClient } from '@supabase/supabase-js'
import { SUPABASE_URL, SUPABASE_ANON_KEY, isConfigured } from './config.js'
import { todayIso } from './model.js'

export const supa = isConfigured() ? createClient(SUPABASE_URL, SUPABASE_ANON_KEY) : null

// ── Auth ──
export const getSession = async () => (await supa.auth.getSession()).data.session
export const onAuthChange = cb => supa.auth.onAuthStateChange((_e, session) => cb(session))
export async function signIn(email, password) {
  const { error } = await supa.auth.signInWithPassword({ email, password })
  if (error) throw error
}
export const signOut = () => supa.auth.signOut()

export async function isMember(userId) {
  const { data, error } = await supa.from('worklog_members').select('user_id').eq('user_id', userId).maybeSingle()
  if (error) throw error
  return !!data
}

const must = ({ data, error }) => { if (error) throw error; return data }
async function readAll(build) {
  const rows = []
  for (let from = 0; ; from += 1000) {
    const data = must(await build().range(from, from + 999))
    rows.push(...data)
    if (data.length < 1000) return rows
  }
}

// ── Status-list revision counter ──
// { next, last_rev, last_date }: the revision the next export gets, and the last one saved.
// Shared through rm_settings so every PC agrees; before that SQL is run it stays on this PC.
const META_KEY = 'vt_list_meta'
export const localMeta = () => { try { return JSON.parse(localStorage.getItem(META_KEY) || 'null') } catch { return null } }
export async function saveListMeta(value) {
  try { localStorage.setItem(META_KEY, JSON.stringify(value)) } catch {}
  const { error } = await supa.from('rm_settings').upsert({ key: 'status_list', value, updated_at: new Date().toISOString() })
  if (error) throw error
}

// ── Load ──
export async function fetchAll() {
  const [materials, evaluations, events, runs, products, evidence, files, listMeta] = await Promise.all([
    readAll(() => supa.from('rm_materials').select('*').is('removed_at', null).order('folder')),
    readAll(() => supa.from('rm_evaluations').select('*').is('removed_at', null).order('folder')),
    readAll(() => supa.from('rm_events').select('*').order('event_date').order('created_at')),
    supa.from('rm_scan_runs').select('*').order('started_at', { ascending: false }).limit(1).then(must),
    // project groups and BOMs; empty until the v0.4.0 SQL has been run
    readAll(() => supa.from('rm_products').select('*').order('name')).catch(() => []),
    // request evidence images; empty until the v0.6.0 SQL has been run
    readAll(() => supa.from('rm_evidence').select('*').order('created_at')).catch(() => []),
    // documents in each candidate's Document folders; empty until the v0.7.0 SQL
    readAll(() => supa.from('rm_files').select('*').order('doc_date')).catch(() => []),
    // status-list revision counter; empty until the v0.17.2 SQL has been run
    supa.from('rm_settings').select('value').eq('key', 'status_list').maybeSingle().then(r => r.error ? null : r.data?.value ?? null),
  ])
  return { materials, evaluations, events, products, evidence, files, listMeta: listMeta ?? localMeta(), lastRun: runs[0] ?? null }
}

// ── Writes (app-owned columns only) ──
const EVAL_FIELDS = ['candidate_name', 'coa', 'docs', 'qc', 'outcome', 'supplier', 'manufacturer', 'avl_listed', 'item_code', 'next_action', 'notes']
const pick = (obj, keys) => Object.fromEntries(Object.entries(obj).filter(([k]) => keys.includes(k)))

// The comparison file for one evaluation (null if none scanned yet).
export async function fetchDoc(evaluationId) {
  return must(await supa.from('rm_eval_docs').select('body,updated_at').eq('evaluation_id', evaluationId).maybeSingle())
}
export async function fetchGlossary() {
  return Object.fromEntries((await readAll(() => supa.from('rm_glossary').select('thai,english'))).map(r => [r.thai, r.english]))
}

export const updateEvaluation = async (id, patch) =>
  must(await supa.from('rm_evaluations').update(pick(patch, EVAL_FIELDS)).eq('id', id).select('*').single())

export const updateMaterial = async (id, patch) =>
  must(await supa.from('rm_materials').update(pick(patch, ['kind', 'products', 'notes'])).eq('id', id).select('*').single())

export const addEvent = async ev =>
  must(await supa.from('rm_events').insert({ ...pick(ev, ['material_id', 'evaluation_id', 'kind', 'event_date', 'what', 'party', 'note', ...(ev.topic ? ['topic'] : [])]), source: 'app' }).select('*').single())

// A stage change as a dated timeline entry (v0.7): what = stage key, note = new value.
export const addStageEvent = async (r, key, value, date = todayIso()) =>
  must(await supa.from('rm_events').insert({ material_id: r.material.id, evaluation_id: r.id, kind: 'stage', event_date: date, what: key, note: value == null ? null : String(value), source: 'app' }).select('*').single())

// Undo puts back exactly what was deleted, same ids.
export const restoreEvent = async row => must(await supa.from('rm_events').insert(row).select('*').single())
export const restoreEvidence = async rows => rows.length ? must(await supa.from('rm_evidence').insert(rows).select('*')) : []
export const removeEvidenceRows = async ids => { if (ids.length) must(await supa.from('rm_evidence').delete().in('id', ids)) }

export const updateEvent = async (id, patch) =>
  must(await supa.from('rm_events').update(pick(patch, ['event_date', 'what', 'party', 'note', 'closed_on', 'estimated'])).eq('id', id).select('*').single())

// Image files stay in the bucket until the delete can no longer be undone
// (see undo.js purge); only the rows go now.
export async function deleteEvent(id) {
  must(await supa.from('rm_events').delete().eq('id', id).neq('source', 'scan'))
}
export const purgeFiles = async paths => { if (paths.length) await supa.storage.from(BUCKET).remove(paths) }

// ── Request evidence images (private bucket, members only) ──
const BUCKET = 'rm-evidence'
const extOf = f => (f.name?.match(/\.([a-z0-9]{1,5})$/i)?.[1] || f.type.split('/')[1] || 'png').toLowerCase()
// Screenshots and photos go up as JPEG with the long side at most 1600 px
// (smaller originals keep their own format), and are cached a year by the
// browser: a path never gets new content.
const MAX_SIDE = 1600
async function shrinkImage(file) {
  if (!/^image\/(png|jpe?g|webp|bmp)$/i.test(file.type || '') || typeof createImageBitmap !== 'function') return file
  try {
    const bmp = await createImageBitmap(file)
    const k = Math.min(1, MAX_SIDE / Math.max(bmp.width, bmp.height))
    const w = Math.round(bmp.width * k), h = Math.round(bmp.height * k)
    const c = document.createElement('canvas'); c.width = w; c.height = h
    const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, w, h); g.drawImage(bmp, 0, 0, w, h); bmp.close?.()
    const blob = await new Promise(res => c.toBlob(res, 'image/jpeg', 0.85))
    if (!blob || (k === 1 && blob.size >= file.size)) return file
    return new File([blob], (file.name || 'image').replace(/\.[a-z0-9]{1,5}$/i, '') + '.jpg', { type: 'image/jpeg' })
  } catch { return file }
}
export async function addEvidence(ev, original) {
  const file = await shrinkImage(original)
  const path = `${ev.evaluation_id || ev.material_id}/${ev.id}/${crypto.randomUUID()}.${extOf(file)}`
  must(await supa.storage.from(BUCKET).upload(path, file, { contentType: file.type || 'image/png', cacheControl: '31536000' }))
  return must(await supa.from('rm_evidence').insert({ event_id: ev.id, path, file_name: file.name || null }).select('*').single())
}
export async function deleteEvidence(row) {
  must(await supa.from('rm_evidence').delete().eq('id', row.id))
}
// Short-lived links for the thumbnails; { path: url }. A view link gets them
// with its data instead (setViewUrls).
let viewUrls = null
export const setViewUrls = map => { viewUrls = map }
//
// Signed links live 7 days and are kept in localStorage, reused until a day
// is left: the same URL each time lets the browser answer from its own cache
// instead of downloading the file again (Supabase egress).
const SIGN_SECS = 7 * 86400, MIN_LEFT = 86400e3, LS_KEY = 'vetted.signed.v1'
let signed = null
const signedStore = () => {
  if (signed) return signed
  try { signed = JSON.parse(localStorage.getItem(LS_KEY)) || {} } catch { signed = {} }
  const now = Date.now()
  for (const k in signed) if (!(signed[k].exp - now > MIN_LEFT)) delete signed[k]
  return signed
}
const saveSigned = () => { try { localStorage.setItem(LS_KEY, JSON.stringify(signed)) } catch {} }
const cachedLink = key => { const e = signedStore()[key]; return e && e.exp - Date.now() > MIN_LEFT ? e.url : null }
const keepLink = (key, url) => { signedStore()[key] = { url, exp: Date.now() + SIGN_SECS * 1000 } }
// True when a link is gone or about to go (read from the token's own exp).
export function linkStale(url) {
  const t = /[?&]token=([^&]+)/.exec(url || '')?.[1]
  if (!t) return false
  try {
    const exp = JSON.parse(atob(t.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).exp
    return exp * 1000 - Date.now() < 60e3
  } catch { return false }
}

export async function evidenceUrls(paths) {
  if (!paths.length) return {}
  if (viewUrls) return Object.fromEntries(paths.filter(p => viewUrls[p]).map(p => [p, viewUrls[p]]))
  const out = {}, need = []
  for (const p of paths) { const u = cachedLink(`e:${p}`); if (u) out[p] = u; else need.push(p) }
  if (need.length) {
    const data = must(await supa.storage.from(BUCKET).createSignedUrls(need, SIGN_SECS))
    for (const x of data) if (x.signedUrl) { out[x.path] = x.signedUrl; keepLink(`e:${x.path}`, x.signedUrl) }
    saveSigned()
  }
  return out
}

// ── Stored documents (Selection Form + CoA scans uploaded by the scan) ──
// ver = the file's mtime: a CoA re-uploaded over the same path gets a new link,
// so the browser does not show its cached old copy.
export async function fileUrl(path, ver = '') {
  if (viewUrls) return viewUrls[`files/${path}`] ?? null
  const key = `f:${path}|${ver}`
  const hit = cachedLink(key)
  if (hit) return hit
  const url = must(await supa.storage.from('rm-files').createSignedUrl(path, SIGN_SECS)).signedUrl
  keepLink(key, url); saveSigned()
  return url
}

// ── Manager view link ──
export const fetchShares = async () => must(await supa.from('rm_shares').select('*').is('revoked_at', null).order('created_at'))
export async function createShare() {
  const bytes = crypto.getRandomValues(new Uint8Array(18))
  const token = btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  return must(await supa.from('rm_shares').insert({ token, label: 'Managers' }).select('*').single())
}
export const revokeShare = async token => must(await supa.from('rm_shares').update({ revoked_at: new Date().toISOString() }).eq('token', token))

// The view link reads through the server (api/view.js), never with the anon key.
async function viewGet(token, extra = '') {
  const res = await fetch(`/api/view?t=${encodeURIComponent(token)}${extra}`)
  if (res.status === 404 || res.status === 403) throw Object.assign(new Error('This view link has been turned off. Ask Alex for a new one.'), { revoked: true })
  if (!res.ok) throw new Error(`Couldn't load (${res.status})`)
  return res.json()
}
export async function fetchView(token) {
  const d = await viewGet(token)
  setViewUrls(d.urls || {})
  return d
}
export const fetchViewDoc = (token, id) => viewGet(token, `&doc=${encodeURIComponent(id)}`)

// Desktop only: scan the folder in the Electron main process as this user.
export async function runScan(root, upload = false) {
  const session = await getSession()
  return window.electronAPI.scan({ url: SUPABASE_URL, key: SUPABASE_ANON_KEY, token: session.access_token, root, upload })
}
