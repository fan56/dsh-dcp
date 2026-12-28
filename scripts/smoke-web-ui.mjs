#!/usr/bin/env node
/**
 * Real Web UI smoke test: boots a scratch `dsh` profile with `dsh-base`,
 * `dsh-web-app`, and packed `@aiwayds/dsh-dcp`, opens the Web UI in headless
 * Chrome over CDP (zero extra test dependencies), opens the DCP panel from the
 * sidebar navigation entry, verifies `[data-dcp-config-page]` renders cleanly
 * with zero uncaught errors, switches to the compaction-strategy tab, edits a
 * setting, saves it, and confirms live persistence.
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(await readFile(path.join(repoRoot, 'package.json'), 'utf8'))
const ownName = pkg.name

/** Optional proof directory from the environment; unset skips screenshots. */
const proofDir = process.env.DSH_DCP_PROOF_DIR ? path.resolve(process.env.DSH_DCP_PROOF_DIR) : ''

const UI_COPY = {
  ru: {
    title: 'Язык интерфейса (uiLanguage)',
    hint: 'Язык текста интерфейса плагина. Не влияет на язык сводок и уведомлений.',
    panelTitle: 'Сжатие контекста dsh-dcp',
  },
  en: {
    title: 'Interface language (uiLanguage)',
  },
}

function findChrome() {
  const candidates = []
  if (process.env.CHROME_PATH) candidates.push(process.env.CHROME_PATH)
  for (const bin of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']) {
    try {
      const resolved = execFileSync('which', [bin], { encoding: 'utf8' }).trim()
      if (resolved) candidates.push(resolved)
    } catch { /* not on PATH */ }
  }
  candidates.push(
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  )
  const abBrowsers = path.join(homedir(), '.agent-browser', 'browsers')
  if (existsSync(abBrowsers)) {
    for (const dir of readdirSync(abBrowsers).sort().reverse()) {
      candidates.push(
        path.join(abBrowsers, dir, 'chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
        path.join(abBrowsers, dir, 'chrome-linux64', 'chrome'),
      )
    }
  }
  return candidates.find((candidate) => existsSync(candidate))
}

function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  return /** @type {Promise<void>} */ (new Promise((resolve) => {
    let settled = false
    const done = () => {
      if (settled) return
      settled = true
      resolve()
    }
    child.once('close', done)
    try { child.kill('SIGTERM') } catch { done(); return }
    const killTimer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch { /* already gone */ }
      done()
    }, 1500)
    if (typeof killTimer.unref === 'function') killTimer.unref()
  }))
}

function launchDsh(profile, home) {
  const proc = spawn('dsh', ['--profile', 'smoke-web', '--no-open', '--host', '127.0.0.1', '--port', '0'], {
    cwd: profile,
    env: {
      ...process.env,
      DSH_HOME: home,
      DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY || 'sk-smoke-dummy',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  let out = ''
  let err = ''
  const url = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`dsh web did not print a local URL within 45s.\nstdout:\n${out}\nstderr:\n${err}`)), 45000)
    const inspect = () => {
      const match = /https?:\/\/127\.0\.0\.1:\d+\S*/.exec(`${out}\n${err}`)
      if (match) {
        clearTimeout(timer)
        resolve(match[0])
      }
    }
    proc.stdout.setEncoding('utf8')
    proc.stderr.setEncoding('utf8')
    proc.stdout.on('data', (chunk) => { out += chunk; inspect() })
    proc.stderr.on('data', (chunk) => { err += chunk; inspect() })
    proc.once('exit', (code) => {
      clearTimeout(timer)
      reject(new Error(`dsh web exited early (${code}).\nstdout:\n${out}\nstderr:\n${err}`))
    })
  })

  return { proc, url, getOut: () => out, getErr: () => err }
}

async function openCdpPage(chromeBin, userDataDir) {
  const chrome = spawn(chromeBin, [
    '--headless=new',
    '--window-size=1440,960',
    '--remote-debugging-port=0',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--no-first-run',
    '--no-default-browser-check',
    `--user-data-dir=${userDataDir}`,
    'about:blank',
  ], { stdio: ['ignore', 'pipe', 'pipe'] })

  let chromeErr = ''
  const cdpUrl = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Chrome did not expose DevTools within 15s:\n${chromeErr}`)), 15000)
    chrome.stderr.setEncoding('utf8')
    chrome.stderr.on('data', (chunk) => {
      chromeErr += chunk
      const match = /DevTools listening on (ws:\/\/\S+)/.exec(chromeErr)
      if (match) {
        clearTimeout(timer)
        resolve(match[1])
      }
    })
    chrome.once('exit', (code) => {
      clearTimeout(timer)
      reject(new Error(`Chrome exited early (${code}):\n${chromeErr}`))
    })
  })

  const cdpPort = new URL(cdpUrl).port
  let pageWsUrl
  const deadline = Date.now() + 10000
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`)
      if (res.ok) {
        const targets = await res.json()
        const page = Array.isArray(targets) ? targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl) : undefined
        if (page) {
          pageWsUrl = page.webSocketDebuggerUrl
          break
        }
      }
    } catch { /* retry */ }
    await delay(100)
  }
  if (!pageWsUrl) throw new Error('Chrome CDP exposed no page target')

  const ws = new WebSocket(pageWsUrl)
  await /** @type {Promise<void>} */ (new Promise((resolve, reject) => {
    ws.addEventListener('open', () => resolve(), { once: true })
    ws.addEventListener('error', (event) => reject(new Error(`CDP WebSocket error: ${/** @type {any} */ (event).message ?? 'unknown'}`)), { once: true })
  }))

  let nextId = 1
  const pending = new Map()
  const exceptions = []
  ws.addEventListener('message', (event) => {
    const msg = JSON.parse(String(event.data))
    if (msg.id !== undefined && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.error) reject(new Error(`CDP ${msg.error.code}: ${msg.error.message}`))
      else resolve(msg.result)
      return
    }
    if (msg.method === 'Runtime.exceptionThrown') {
      const details = msg.params?.exceptionDetails
      exceptions.push(String(details?.exception?.description || details?.text || 'uncaught exception'))
    }
  })

  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++
    pending.set(id, { resolve, reject })
    ws.send(JSON.stringify({ id, method, params }))
  })

  return { chrome, ws, call, exceptions }
}

const chromeBin = findChrome()
if (!chromeBin) {
  console.error('smoke-web-ui: FAIL — no Chrome/Chromium binary found (set CHROME_PATH)')
  process.exit(1)
}

const work = mkdtempSync(path.join(tmpdir(), 'dsh-dcp-web-smoke-'))
const home = path.join(work, 'dsh-home')
const profile = path.join(home, 'profiles', 'smoke-web')
const chromeProfile = path.join(work, 'chrome-profile')
mkdirSync(profile, { recursive: true })
mkdirSync(chromeProfile, { recursive: true })

function fail(message, detail = '') {
  console.error(`smoke-web-ui: FAIL — ${message}`)
  if (detail) console.error(detail.split('\n').slice(0, 40).join('\n'))
  console.error(`smoke-web-ui: scratch kept at ${work}`)
  process.exitCode = 1
}

function readPatchFile(patchPath) {
  return existsSync(patchPath) ? readFileSync(patchPath, 'utf8') : ''
}

/** Values from line-anchored `uiLanguage:` lines of the patch file, in order. */
function uiLanguageValues(patch) {
  return [...patch.matchAll(/^[ \t]*uiLanguage:[ \t]*['"]?([A-Za-z]+)['"]?[ \t]*$/gm)].map((match) => match[1])
}

/** Last line-anchored `uiLanguage:` value in the patch file. */
function lastUiLanguageValue(patch) {
  return uiLanguageValues(patch).at(-1)
}

/** Shared DOM drivers for the uiLanguage row inside the DCP panel. */
function createUiLanguageDriver(cdp) {
  const evalInPage = async (expression, awaitPromise = false) => {
    const res = await cdp.call('Runtime.evaluate', {
      expression,
      awaitPromise,
      returnByValue: true,
    })
    return res?.result?.value
  }

  const ensureRowExpr = `(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
    const rowSel = '[data-field-row="uiLanguage"]'
    const groupSel = '#dsh-dcp-f-uiLanguage'
    let row = document.querySelector(rowSel)
    if (!row || !document.querySelector(groupSel)) {
      const labelOf = (el) => (el.getAttribute('aria-label') || el.textContent || '').trim()
      const entry = [...document.querySelectorAll('button, [role="button"], [role="listitem"], a')]
        .find((el) => /^(DCP|DCP 压缩|DCP-сжатие)$/i.test(labelOf(el)))
      if (entry) entry.click()
      const openDeadline = Date.now() + 10000
      while (Date.now() < openDeadline && !(document.querySelector(rowSel) && document.querySelector(groupSel))) await sleep(100)
      row = document.querySelector(rowSel)
    }
    if (row && row.closest('[hidden]')) {
      const strategyTab = document.querySelector('#dsh-dcp-tab-strategy')
      if (strategyTab) strategyTab.click()
      await sleep(200)
    }
    if (!document.querySelector(rowSel) || !document.querySelector(groupSel)) {
      return { ok: false, reason: 'uiLanguage row or control not found' }
    }
    return { ok: true }
  })()`

  const readRowExpr = `(() => {
    const row = document.querySelector('[data-field-row="uiLanguage"]')
    if (!row) return { ok: false, reason: 'uiLanguage field row not found' }
    const titleEl = row.querySelector('.dsh-dcp-field-name')
    const hintEl = row.querySelector('.dsh-dcp-field-desc')
    const group = document.querySelector('#dsh-dcp-f-uiLanguage')
    if (!titleEl || !hintEl || !group) {
      return {
        ok: false,
        reason: 'uiLanguage row missing its title, hint or segmented control',
        hasTitle: Boolean(titleEl),
        hasHint: Boolean(hintEl),
        hasControl: Boolean(group),
      }
    }
    return {
      ok: true,
      title: (titleEl.textContent || '').trim(),
      hint: (hintEl.textContent || '').trim(),
      active: [...group.querySelectorAll('[data-value]')].filter((b) => b.getAttribute('data-active') === 'true').map((b) => b.getAttribute('data-value')),
      options: [...group.querySelectorAll('[data-value]')].map((b) => ({ value: b.getAttribute('data-value'), text: (b.textContent || '').trim() })),
    }
  })()`

  const switchExpr = (value) => `(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
    const ensure = await (${ensureRowExpr})
    if (!ensure || !ensure.ok) return { ok: false, step: 'ensure-panel', reason: ensure ? ensure.reason : 'ensure check returned nothing' }
    const target = document.querySelector('#dsh-dcp-f-uiLanguage [data-value="${value}"]')
    if (!target) {
      return {
        ok: false,
        step: 'find-option',
        reason: 'uiLanguage option "${value}" not found',
        options: [...document.querySelectorAll('#dsh-dcp-f-uiLanguage [data-value]')].map((b) => b.getAttribute('data-value')),
      }
    }
    if (target.disabled) return { ok: false, step: 'option-disabled', reason: 'uiLanguage option "${value}" is disabled' }
    target.click()
    await sleep(200)
    const footerStatus = () => document.querySelector('[data-footer="save"] [role="status"]')
    const neutralDeadline = Date.now() + 5000
    while (Date.now() < neutralDeadline && footerStatus()?.getAttribute('data-tone') === 'ok') await sleep(50)
    const saveBtn = document.querySelector('[data-testid="dcp-save"]')
    if (!saveBtn) return { ok: false, step: 'find-save', reason: 'missing [data-testid="dcp-save"]' }
    const enableDeadline = Date.now() + 5000
    while (Date.now() < enableDeadline && saveBtn.disabled) await sleep(100)
    if (saveBtn.disabled) {
      return {
        ok: false,
        step: 'save-disabled',
        reason: 'save button stayed disabled after selecting uiLanguage=${value}',
        status: footerStatus() ? footerStatus().textContent || '' : '',
      }
    }
    saveBtn.click()
    const toneDeadline = Date.now() + 15000
    let tone = ''
    let statusText = ''
    while (Date.now() < toneDeadline) {
      await sleep(100)
      const status = footerStatus()
      tone = status ? status.getAttribute('data-tone') || '' : ''
      statusText = status ? status.textContent || '' : ''
      if (tone === 'ok' || tone === 'err') break
    }
    const active = [...document.querySelectorAll('#dsh-dcp-f-uiLanguage [data-value]')]
      .filter((b) => b.getAttribute('data-active') === 'true')
      .map((b) => b.getAttribute('data-value'))
    return { ok: tone === 'ok', step: 'save', value: '${value}', tone, statusText, active, saveDisabled: saveBtn.disabled }
  })()`

  const readRow = async () => {
    const ensure = await evalInPage(ensureRowExpr, true)
    const row = await evalInPage(readRowExpr)
    if (row && row.ok) return row
    return { ...(row || { ok: false, reason: 'no row result' }), ensure }
  }

  const waitRow = async (matches, timeoutMs = 8000) => {
    const deadline = Date.now() + timeoutMs
    let row = null
    while (Date.now() < deadline) {
      row = await readRow()
      if (row?.ok && matches(row)) return row
      await delay(150)
    }
    return row
  }

  const readPanelTitle = async () => evalInPage(`(() => {
    const el = document.querySelector('[data-dcp-sidebar-panel] .dsh-dcp-panel-title')
    return el ? (el.textContent || '').trim() : null
  })()`)

  const waitPanelTitle = async (expected, timeoutMs = 8000) => {
    const deadline = Date.now() + timeoutMs
    let actual = null
    while (Date.now() < deadline) {
      actual = await readPanelTitle()
      if (actual === expected) return { ok: true, actual }
      await delay(150)
    }
    return { ok: false, actual }
  }

  return { evalInPage, ensureRowExpr, readRowExpr, switchExpr, readRow, waitRow, readPanelTitle, waitPanelTitle }
}

/** Open (or find) the DCP panel in the Web UI, clicking the sidebar entry if needed. */
async function waitForPanelOpen(cdp, timeoutMs = 40000) {
  const openPageExpr = `(() => {
    const sidebarPanel = document.querySelector('[data-dcp-sidebar-panel]')
    const configPage = sidebarPanel ? sidebarPanel.querySelector('[data-dcp-config-page]') : null
    if (configPage) {
      return { state: 'page_open', viaSidebar: true, hasStats: Boolean(configPage.querySelector('[data-section="stats"]')), text: (configPage.textContent || '').slice(0, 200) }
    }
    const unavailable = document.querySelector('[data-dcp-config-unavailable]')
    if (unavailable) {
      return { state: 'unavailable', text: unavailable.textContent || '' }
    }
    const buttons = [...document.querySelectorAll('button, [role="button"], [role="listitem"], a')]
    const labelOf = (el) => (el.getAttribute('aria-label') || el.textContent || '').trim()
    const sidebarEntry = buttons.find((el) => /^(DCP|DCP 压缩|DCP-сжатие)$/i.test(labelOf(el)))
    if (sidebarEntry) {
      sidebarEntry.click()
      return { state: 'clicked_sidebar_entry', label: labelOf(sidebarEntry) }
    }
    const openSidebar = buttons.find((el) => /open sidebar|打开侧边栏/i.test(el.getAttribute('aria-label') || ''))
    if (openSidebar) {
      openSidebar.click()
      return { state: 'clicked_open_sidebar' }
    }
    return { state: 'waiting', sample: buttons.slice(0, 15).map(labelOf).filter(Boolean) }
  })()`

  let lastProbe = { state: 'init' }
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const evalRes = await cdp.call('Runtime.evaluate', { expression: openPageExpr, returnByValue: true })
    if (evalRes?.result?.value) {
      lastProbe = evalRes.result.value
      if (lastProbe.state === 'page_open' || lastProbe.state === 'unavailable') break
    }
    await delay(400)
  }
  return lastProbe
}

/**
 * Drive the uiLanguage segmented control through auto -> ru -> auto in the live
 * panel: assert persistence in cordis.patch.yml, the row title/hint switching
 * to the Russian dictionary strings and back, and capture proof screenshots
 * when DSH_DCP_PROOF_DIR is set.
 */
async function verifyUiLanguageSwitch(cdp, profile, getDshErr) {
  const patchPath = path.join(profile, 'cordis.patch.yml')
  const RU_UI_LANGUAGE = UI_COPY.ru.title
  const RU_UI_LANGUAGE_HINT = UI_COPY.ru.hint
  const { evalInPage, switchExpr, readRow, waitRow } = createUiLanguageDriver(cdp)

  const readPatch = () => readPatchFile(patchPath)

  const captureProof = async (name) => {
    if (!proofDir) {
      console.log(`smoke-web-ui: DSH_DCP_PROOF_DIR is not set; skipping proof screenshot ${name}`)
      return { file: null, size: 0, skipped: true }
    }
    try {
      await evalInPage(`(async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
        const dismiss = [...document.querySelectorAll('button, [role="button"]')]
          .find((el) => /^(继续|Continue|Продолжить)$/i.test((el.textContent || '').trim()))
        if (dismiss) {
          dismiss.click()
          await sleep(300)
        }
        const row = document.querySelector('[data-field-row="uiLanguage"]')
        if (row && typeof row.scrollIntoView === 'function') row.scrollIntoView({ block: 'center' })
        await sleep(200)
        return true
      })()`, true)
      const shot = await cdp.call('Page.captureScreenshot', { format: 'png' })
      const bytes = Buffer.from(shot.data, 'base64')
      mkdirSync(proofDir, { recursive: true })
      const file = path.join(proofDir, name)
      writeFileSync(file, bytes)
      return { file, size: bytes.length, skipped: false }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      console.warn(`smoke-web-ui: WARN — proof screenshot ${name} failed (${message}); continuing`)
      return { file: null, size: 0, skipped: false, error: message }
    }
  }

  const shotDescription = (shot) => {
    if (shot.file) return `${shot.file} ${shot.size}B`
    if (shot.skipped) return 'skipped (DSH_DCP_PROOF_DIR unset)'
    return `failed (${shot.error})`
  }

  const failureDetail = (extra) => JSON.stringify({
    ...extra,
    exceptions: cdp.exceptions,
    dshErrTail: getDshErr().slice(-800),
  }, null, 2)

  const initialRow = await readRow()
  if (!initialRow?.ok) {
    return {
      ok: false,
      failure: `uiLanguage step 1 (read initial auto row): expected [data-field-row="uiLanguage"] with title, hint and #dsh-dcp-f-uiLanguage; got ${JSON.stringify(initialRow)}`,
      detail: failureDetail({ initialRow }),
    }
  }
  if (initialRow.active.length !== 1 || initialRow.active[0] !== 'auto') {
    return {
      ok: false,
      failure: `uiLanguage step 1 (initial active option): expected active option ["auto"]; got ${JSON.stringify(initialRow.active)} (title=${JSON.stringify(initialRow.title)})`,
      detail: failureDetail({ initialRow }),
    }
  }
  const initialTitle = initialRow.title
  const initialHint = initialRow.hint

  const ruSwitch = await evalInPage(switchExpr('ru'), true)
  const ruPatch = readPatch()
  if (!ruSwitch?.ok) {
    return {
      ok: false,
      failure: `uiLanguage step 2 (select ru and save): expected the save status tone to be "ok" after choosing uiLanguage=ru; got ${JSON.stringify(ruSwitch)}`,
      detail: failureDetail({ initialRow, ruSwitch, ruPatch }),
    }
  }
  if (lastUiLanguageValue(ruPatch) !== 'ru') {
    return {
      ok: false,
      failure: `uiLanguage step 2 (persist ru): expected cordis.patch.yml to contain a line "uiLanguage: ru"; got value ${JSON.stringify(lastUiLanguageValue(ruPatch))} in:\n${ruPatch}`,
      detail: failureDetail({ initialRow, ruSwitch, ruPatch }),
    }
  }
  const ruRow = await waitRow((row) => row.title === RU_UI_LANGUAGE && row.hint === RU_UI_LANGUAGE_HINT && row.active.length === 1 && row.active[0] === 'ru')
  if (!ruRow?.ok || ruRow.title !== RU_UI_LANGUAGE || ruRow.hint !== RU_UI_LANGUAGE_HINT || ruRow.active.length !== 1 || ruRow.active[0] !== 'ru') {
    return {
      ok: false,
      failure: `uiLanguage step 2 (ru row text): expected title ${JSON.stringify(RU_UI_LANGUAGE)}, hint ${JSON.stringify(RU_UI_LANGUAGE_HINT)} and active ["ru"]; got title ${JSON.stringify(ruRow?.title)}, hint ${JSON.stringify(ruRow?.hint)} and active ${JSON.stringify(ruRow?.active)}`,
      detail: failureDetail({ initialRow, ruSwitch, ruPatch, ruRow }),
    }
  }
  if (ruRow.title === initialTitle) {
    return {
      ok: false,
      failure: `uiLanguage step 2 (ru row differs from auto): expected the ru title to differ from the initial auto title ${JSON.stringify(initialTitle)}; got the same title`,
      detail: failureDetail({ initialRow, ruRow }),
    }
  }
  const ruShot = await captureProof('web-ui-ru.png')

  const autoSwitch = await evalInPage(switchExpr('auto'), true)
  const autoPatch = readPatch()
  if (!autoSwitch?.ok) {
    return {
      ok: false,
      failure: `uiLanguage step 3 (select auto and save): expected the save status tone to be "ok" after choosing uiLanguage=auto; got ${JSON.stringify(autoSwitch)}`,
      detail: failureDetail({ initialRow, autoSwitch, autoPatch }),
    }
  }
  if (lastUiLanguageValue(autoPatch) !== 'auto') {
    return {
      ok: false,
      failure: `uiLanguage step 3 (persist auto): expected cordis.patch.yml to contain a line "uiLanguage: auto"; got value ${JSON.stringify(lastUiLanguageValue(autoPatch))} in:\n${autoPatch}`,
      detail: failureDetail({ initialRow, autoSwitch, autoPatch }),
    }
  }
  const autoRow = await waitRow((row) => row.title === initialTitle && row.hint === initialHint && row.active.length === 1 && row.active[0] === 'auto')
  if (!autoRow?.ok || autoRow.title !== initialTitle || autoRow.hint !== initialHint || autoRow.active.length !== 1 || autoRow.active[0] !== 'auto') {
    return {
      ok: false,
      failure: `uiLanguage step 3 (auto row text): expected the initial title ${JSON.stringify(initialTitle)}, hint ${JSON.stringify(initialHint)} and active ["auto"]; got title ${JSON.stringify(autoRow?.title)}, hint ${JSON.stringify(autoRow?.hint)} and active ${JSON.stringify(autoRow?.active)}`,
      detail: failureDetail({ initialRow, autoSwitch, autoPatch, autoRow }),
    }
  }
  const autoShot = await captureProof('web-ui-auto.png')

  return {
    ok: true,
    evidence: `uiLanguage=ru->auto (initialTitle=${JSON.stringify(initialTitle)}, ruTitle=${JSON.stringify(ruRow.title)}, autoTitle=${JSON.stringify(autoRow.title)}, proof=${shotDescription(ruShot)} + ${shotDescription(autoShot)})`,
  }
}

/**
 * Cold start and explicit-en coverage: persist `uiLanguage: ru` through the
 * UI, stop and restart dsh on the same scratch profile, assert the panel opens
 * in Russian, then pick explicit `en` and assert the row switches to English
 * (the host language is Chinese, so explicit en is distinguishable from auto).
 */
async function verifyColdStartAndExplicitEn(cdp, profile, restartDsh, getDshErr) {
  const patchPath = path.join(profile, 'cordis.patch.yml')
  const { evalInPage, switchExpr, readRow, waitRow, waitPanelTitle } = createUiLanguageDriver(cdp)
  const readPatch = () => readPatchFile(patchPath)
  const failureDetail = (extra) => JSON.stringify({
    ...extra,
    exceptions: cdp.exceptions,
    dshErrTail: getDshErr().slice(-800),
  }, null, 2)

  // Step 1: persist uiLanguage: ru via the UI so the profile config carries it across a restart.
  const ruSwitch = await evalInPage(switchExpr('ru'), true)
  const ruPatch = readPatch()
  if (!ruSwitch?.ok) {
    return {
      ok: false,
      failure: `cold-start step 1 (select ru and save before restart): expected the save status tone to be "ok" after choosing uiLanguage=ru; got ${JSON.stringify(ruSwitch)}`,
      detail: failureDetail({ ruSwitch, ruPatch }),
    }
  }
  if (lastUiLanguageValue(ruPatch) !== 'ru') {
    return {
      ok: false,
      failure: `cold-start step 1 (persist ru before restart): expected cordis.patch.yml to contain a line "uiLanguage: ru"; got value ${JSON.stringify(lastUiLanguageValue(ruPatch))} in:\n${ruPatch}`,
      detail: failureDetail({ ruSwitch, ruPatch }),
    }
  }
  const ruRowBeforeRestart = await waitRow((row) => row.title === UI_COPY.ru.title && row.hint === UI_COPY.ru.hint && row.active.length === 1 && row.active[0] === 'ru')
  if (!ruRowBeforeRestart?.ok || ruRowBeforeRestart.title !== UI_COPY.ru.title || ruRowBeforeRestart.active.length !== 1 || ruRowBeforeRestart.active[0] !== 'ru') {
    return {
      ok: false,
      failure: `cold-start step 1 (ru row before restart): expected title ${JSON.stringify(UI_COPY.ru.title)} and active ["ru"]; got title ${JSON.stringify(ruRowBeforeRestart?.title)} and active ${JSON.stringify(ruRowBeforeRestart?.active)}`,
      detail: failureDetail({ ruSwitch, ruPatch, ruRowBeforeRestart }),
    }
  }

  // Step 2: restart dsh on the same scratch profile and reopen the panel.
  const launched = await restartDsh()
  await cdp.call('Page.navigate', { url: launched.url })
  const probe = await waitForPanelOpen(cdp, 40000)
  if (probe.state !== 'page_open') {
    return {
      ok: false,
      failure: `cold-start step 2 (panel open after restart): expected the DCP panel [data-dcp-config-page] to render after restarting dsh with uiLanguage: ru persisted; got state ${JSON.stringify(probe)}`,
      detail: failureDetail({ probe, ruPatch }),
    }
  }

  // Step 3: the first load after restart renders Russian from the profile config.
  const ruRow = await waitRow((row) => row.title === UI_COPY.ru.title && row.hint === UI_COPY.ru.hint && row.active.length === 1 && row.active[0] === 'ru')
  if (!ruRow?.ok || ruRow.title !== UI_COPY.ru.title || ruRow.hint !== UI_COPY.ru.hint || ruRow.active.length !== 1 || ruRow.active[0] !== 'ru') {
    return {
      ok: false,
      failure: `cold-start step 3 (Russian first load): expected uiLanguage row title ${JSON.stringify(UI_COPY.ru.title)}, hint ${JSON.stringify(UI_COPY.ru.hint)} and active ["ru"] on first load after restart; got title ${JSON.stringify(ruRow?.title)}, hint ${JSON.stringify(ruRow?.hint)} and active ${JSON.stringify(ruRow?.active)}`,
      detail: failureDetail({ probe, ruRow, ruPatch }),
    }
  }
  const panelTitle = await waitPanelTitle(UI_COPY.ru.panelTitle)
  if (!panelTitle.ok) {
    return {
      ok: false,
      failure: `cold-start step 4 (Russian panel title): expected the panel title to be ${JSON.stringify(UI_COPY.ru.panelTitle)} on first load after restart; got ${JSON.stringify(panelTitle.actual)}`,
      detail: failureDetail({ probe, ruRow, panelTitle, ruPatch }),
    }
  }
  console.log(`smoke-web-ui: PASS cold-start (panelTitle=${JSON.stringify(panelTitle.actual)}, rowTitle=${JSON.stringify(ruRow.title)}, active=${JSON.stringify(ruRow.active)})`)

  // Step 5: explicit en on the Russian cold-started panel; the host language is Chinese, so auto would render Chinese.
  const enSwitch = await evalInPage(switchExpr('en'), true)
  const enPatch = readPatch()
  if (!enSwitch?.ok) {
    return {
      ok: false,
      failure: `explicit-en step 1 (select en and save): expected the save status tone to be "ok" after choosing uiLanguage=en; got ${JSON.stringify(enSwitch)}`,
      detail: failureDetail({ enSwitch, enPatch }),
    }
  }
  const enValues = uiLanguageValues(enPatch)
  if (lastUiLanguageValue(enPatch) !== 'en' || !enValues.includes('en')) {
    return {
      ok: false,
      failure: `explicit-en step 2 (persist en): expected cordis.patch.yml to contain a line "uiLanguage: en"; got values ${JSON.stringify(enValues)} in:\n${enPatch}`,
      detail: failureDetail({ enSwitch, enPatch }),
    }
  }
  const enRow = await waitRow((row) => row.title === UI_COPY.en.title && row.active.length === 1 && row.active[0] === 'en')
  if (!enRow?.ok || enRow.title !== UI_COPY.en.title || enRow.active.length !== 1 || enRow.active[0] !== 'en') {
    return {
      ok: false,
      failure: `explicit-en step 3 (en row text): expected uiLanguage row title ${JSON.stringify(UI_COPY.en.title)} and active ["en"]; got title ${JSON.stringify(enRow?.title)} and active ${JSON.stringify(enRow?.active)}`,
      detail: failureDetail({ enSwitch, enPatch, enRow }),
    }
  }
  console.log(`smoke-web-ui: PASS explicit-en (rowTitle=${JSON.stringify(enRow.title)}, active=${JSON.stringify(enRow.active)}, patch uiLanguage=en)`)

  return { ok: true }
}

let dshProc
let dshState = { getOut: () => '', getErr: () => '' }
let cdp

try {
  const pack = spawnSync('npm', ['pack', '--pack-destination', work], { cwd: repoRoot, encoding: 'utf8' })
  if (pack.status !== 0 || pack.error) {
    fail('npm pack failed', `${pack.stdout}\n${pack.stderr}`)
    process.exit(1)
  }
  const tarballName = pack.stdout.trim().split('\n').at(-1) ?? ''
  const tarball = path.join(work, tarballName)

  writeFileSync(path.join(profile, 'cordis.yml'), '# dsh profile root\n[]\n')
  writeFileSync(path.join(profile, 'cordis.patch.yml'), '# scratch web smoke profile\n[]\n')
  writeFileSync(path.join(profile, 'pnpm-workspace.yaml'), 'packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\n')
  writeFileSync(path.join(profile, 'package.json'), JSON.stringify({
    name: 'dsh-profile-smoke-web',
    private: true,
    dependencies: {
      [ownName]: `file:${tarball}`,
    },
    dsh: {
      profile: {
        bundles: [
          '@deepseek-ai/dsh-base',
          '@deepseek-ai/dsh-web-app',
          ownName,
        ],
      },
    },
  }, null, 2) + '\n')

  const install = spawnSync('pnpm', ['install'], { cwd: profile, encoding: 'utf8' })
  if (install.status !== 0 || install.error) {
    fail('pnpm install in scratch web profile failed', `${install.stdout}\n${install.stderr}`)
    process.exit(1)
  }

  const launch = async () => {
    const launched = launchDsh(profile, home)
    dshProc = launched.proc
    dshState = launched
    return { url: await launched.url, getOut: launched.getOut, getErr: launched.getErr }
  }
  const restartDsh = async () => {
    await stopChild(dshProc)
    dshProc = undefined
    return launch()
  }

  const firstLaunch = await launch()
  const webUrl = firstLaunch.url

  cdp = await openCdpPage(chromeBin, chromeProfile)
  await cdp.call('Page.enable')
  await cdp.call('Runtime.enable')
  await cdp.call('Page.navigate', { url: webUrl })

  const lastProbe = await waitForPanelOpen(cdp, 40000)

  if (lastProbe.state !== 'page_open') {
    fail(
      `dsh-dcp config page did not render in Web UI (last state: ${lastProbe.state})`,
      JSON.stringify({ lastProbe, exceptions: cdp.exceptions, dshOutTail: dshState.getOut().slice(-800), dshErrTail: dshState.getErr().slice(-800) }, null, 2),
    )
  } else {
    // Stage roundInterval change and click Save to verify live volatile mutation.
    const mutateExpr = `(async () => {
      const strategyTab = document.querySelector('#dsh-dcp-tab-strategy')
      if (!strategyTab) return { ok: false, reason: 'missing strategy tab' }
      strategyTab.click()
      await new Promise((r) => setTimeout(r, 200))
      const input = document.querySelector('[data-field="roundInterval"]')
      if (!input) return { ok: false, reason: 'missing roundInterval input' }
      if (input.getClientRects().length === 0) return { ok: false, reason: 'roundInterval input hidden (strategy tab not active)' }
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
      setter.call(input, '35')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      input.dispatchEvent(new Event('change', { bubbles: true }))
      await new Promise((r) => setTimeout(r, 200))
      const footerButtons = [...document.querySelectorAll('[data-footer="save"] button')]
      const saveBtn = document.querySelector('[data-testid="dcp-save"]') || footerButtons.at(-1)
      if (!saveBtn) return { ok: false, reason: 'missing save button', buttons: footerButtons.map(b => b.textContent) }
      if (saveBtn.disabled) return { ok: false, reason: 'save button stayed disabled', buttons: footerButtons.map(b => b.textContent) }
      const clickedLabel = saveBtn.textContent
      saveBtn.click()
      const status = document.querySelector('[data-footer="save"] [role="status"]')
      const deadline = Date.now() + 15000
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 200))
        const tone = status?.getAttribute('data-tone')
        if (tone === 'ok' || tone === 'err') break
      }
      return {
        ok: true,
        clickedLabel,
        buttons: footerButtons.map(b => ({ text: b.textContent, disabled: b.disabled })),
        tone: status?.getAttribute('data-tone'),
        text: status?.textContent || '',
      }
    })()`
    const saveRes = await cdp.call('Runtime.evaluate', { expression: mutateExpr, awaitPromise: true, returnByValue: true })
    const patchText = existsSync(path.join(profile, 'cordis.patch.yml'))
      ? readFileSync(path.join(profile, 'cordis.patch.yml'), 'utf8')
      : ''
    const relevantExceptions = cdp.exceptions.filter((msg) => /dsh-dcp|dcp/i.test(msg))
    if (relevantExceptions.length > 0) {
      fail('uncaught browser exception in dsh-dcp', relevantExceptions.join('\n---\n'))
    } else if (!saveRes?.result?.value?.ok || !patchText.includes('roundInterval: 35')) {
      fail(
        'save did not persist roundInterval: 35 to cordis.patch.yml',
        JSON.stringify({ save: saveRes?.result?.value, patchText, dshErrTail: dshState.getErr().slice(-1000) }, null, 2),
      )
    } else {
      const uiLanguageResult = await verifyUiLanguageSwitch(cdp, profile, () => dshState.getErr())
      if (!uiLanguageResult.ok) {
        fail(uiLanguageResult.failure, uiLanguageResult.detail)
      } else {
        const pluginsProbeExpr = `(async () => {
          const labelOf = (el) => (el.getAttribute('aria-label') || el.textContent || '').trim()
          const buttons = () => [...document.querySelectorAll('button, [role="button"], a')]
          const waitFor = async (predicate, timeoutMs) => {
            const deadline = Date.now() + timeoutMs
            while (Date.now() < deadline) {
              const value = predicate()
              if (value) return value
              await new Promise((r) => setTimeout(r, 100))
            }
            return null
          }
          const pluginsRow = buttons().find((el) => /^(Plugins|插件)(\\s|$)/i.test(labelOf(el)))
          if (!pluginsRow) {
            return { ok: false, step: 'open-plugins', reason: 'Plugins sidebar entry not found', sample: buttons().slice(0, 30).map(labelOf).filter(Boolean) }
          }
          pluginsRow.click()
          const pluginPanel = await waitFor(() => document.querySelector('[data-plugin-panel]'), 15000)
          if (!pluginPanel) {
            return { ok: false, step: 'open-plugins', reason: 'Plugins panel did not render [data-plugin-panel] after clicking the sidebar entry', sample: buttons().slice(0, 30).map(labelOf).filter(Boolean) }
          }
          const card = await waitFor(() => [...document.querySelectorAll('[data-plugin-package]')]
            .find((el) => /dsh-dcp/i.test(el.getAttribute('data-plugin-package') || '')), 15000)
          if (!card) {
            return { ok: false, step: 'find-package', reason: 'dsh-dcp package card not found in the Plugins panel', packages: [...document.querySelectorAll('[data-plugin-package]')].map((el) => el.getAttribute('data-plugin-package')) }
          }
          const openButton = card.querySelector('button') || card
          openButton.click()
          const detail = await waitFor(() => [...document.querySelectorAll('[data-plugin-detail]')]
            .find((el) => /dsh-dcp/i.test(el.getAttribute('data-plugin-detail') || '')
              && el.querySelector('[data-plugin-name]')
              && /dsh-dcp/i.test((el.querySelector('[data-plugin-name]').textContent || '').trim())), 15000)
          if (!detail) {
            return { ok: false, step: 'open-detail', reason: 'dsh-dcp package detail did not render [data-plugin-detail] with its package name', details: [...document.querySelectorAll('[data-plugin-detail]')].map((el) => el.getAttribute('data-plugin-detail')) }
          }
          const hostConfig = detail.querySelector('[data-plugin-config]')
          const embeddedConfig = detail.querySelector('[data-dcp-plugin-config]')
          const configPage = embeddedConfig ? embeddedConfig.querySelector('[data-dcp-config-page]') : null
          const standalonePanel = detail.querySelector('[data-dcp-sidebar-panel]')
          const embeddedInHost = Boolean(hostConfig && embeddedConfig && hostConfig.contains(embeddedConfig) && configPage && embeddedConfig.contains(configPage))
          return {
            ok: embeddedInHost && !standalonePanel,
            step: 'assert',
            navigated: true,
            packageName: card.getAttribute('data-plugin-package'),
            detailName: (detail.querySelector('[data-plugin-name]').textContent || '').trim(),
            hasHostConfig: Boolean(hostConfig),
            hasEmbeddedConfig: Boolean(embeddedConfig),
            hasConfigPage: Boolean(configPage),
            hasStandalonePanel: Boolean(standalonePanel),
            embeddedInHost,
          }
        })()`
        const pluginsProbeRes = await cdp.call('Runtime.evaluate', { expression: pluginsProbeExpr, awaitPromise: true, returnByValue: true })
        const pluginsProbe = pluginsProbeRes?.result?.value
        if (!pluginsProbe) {
          fail(
            'Plugins probe did not return a result',
            JSON.stringify({ pluginsProbeRes, exceptions: cdp.exceptions, dshErrTail: dshState.getErr().slice(-800) }, null, 2),
          )
        } else if (!pluginsProbe.ok && pluginsProbe.step !== 'assert') {
          fail(
            `Plugins probe failed at step "${pluginsProbe.step}": ${pluginsProbe.reason}`,
            JSON.stringify({ pluginsProbe, exceptions: cdp.exceptions, dshErrTail: dshState.getErr().slice(-800) }, null, 2),
          )
        } else if (!pluginsProbe.ok) {
          fail(
            'Plugins package detail must render the embedded Settings tab config ([data-plugin-config] > [data-dcp-plugin-config] > [data-dcp-config-page]) without the standalone sidebar panel ([data-dcp-sidebar-panel])',
            JSON.stringify(pluginsProbe, null, 2),
          )
        } else {
          const coldStartResult = await verifyColdStartAndExplicitEn(cdp, profile, restartDsh, () => dshState.getErr())
          if (!coldStartResult.ok) {
            fail(coldStartResult.failure, coldStartResult.detail)
          } else {
            console.log(`smoke-web-ui: OK (url=${webUrl}, stats=${lastProbe.hasStats}, persisted roundInterval=35, ${uiLanguageResult.evidence}, pluginsPageChecked=true, pluginsProbe=${JSON.stringify(pluginsProbe)}, coldStart=true, explicitEn=true)`)
          }
        }
      }
    }
  }
} catch (error) {
  fail(error instanceof Error ? error.message : String(error))
} finally {
  if (cdp?.ws) {
    try { cdp.ws.close() } catch { /* ignore */ }
  }
  await Promise.all([stopChild(cdp?.chrome), stopChild(dshProc)])
  if (!process.exitCode) {
    rmSync(work, { recursive: true, force: true })
  }
}
