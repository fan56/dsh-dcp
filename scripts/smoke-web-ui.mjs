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

let dshProc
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

  dshProc = spawn('dsh', ['--profile', 'smoke-web', '--no-open', '--host', '127.0.0.1', '--port', '0'], {
    cwd: profile,
    env: {
      ...process.env,
      DSH_HOME: home,
      DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY || 'sk-smoke-dummy',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  let dshOut = ''
  let dshErr = ''
  const webUrl = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`dsh web did not print a local URL within 45s.\nstdout:\n${dshOut}\nstderr:\n${dshErr}`)), 45000)
    const inspect = () => {
      const match = /https?:\/\/127\.0\.0\.1:\d+\S*/.exec(`${dshOut}\n${dshErr}`)
      if (match) {
        clearTimeout(timer)
        resolve(match[0])
      }
    }
    dshProc.stdout.setEncoding('utf8')
    dshProc.stderr.setEncoding('utf8')
    dshProc.stdout.on('data', (chunk) => { dshOut += chunk; inspect() })
    dshProc.stderr.on('data', (chunk) => { dshErr += chunk; inspect() })
    dshProc.once('exit', (code) => {
      clearTimeout(timer)
      reject(new Error(`dsh web exited early (${code}).\nstdout:\n${dshOut}\nstderr:\n${dshErr}`))
    })
  })

  cdp = await openCdpPage(chromeBin, chromeProfile)
  await cdp.call('Page.enable')
  await cdp.call('Runtime.enable')
  await cdp.call('Page.navigate', { url: webUrl })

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
    const sidebarEntry = buttons.find((el) => /^(DCP|DCP 压缩)$/i.test(labelOf(el)))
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
  const deadline = Date.now() + 40000
  while (Date.now() < deadline) {
    const evalRes = await cdp.call('Runtime.evaluate', { expression: openPageExpr, returnByValue: true })
    if (evalRes?.result?.value) {
      lastProbe = evalRes.result.value
      if (lastProbe.state === 'page_open' || lastProbe.state === 'unavailable') break
    }
    await delay(400)
  }

  if (lastProbe.state !== 'page_open') {
    fail(
      `dsh-dcp config page did not render in Web UI (last state: ${lastProbe.state})`,
      JSON.stringify({ lastProbe, exceptions: cdp.exceptions, dshOutTail: dshOut.slice(-800), dshErrTail: dshErr.slice(-800) }, null, 2),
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
        JSON.stringify({ save: saveRes?.result?.value, patchText, dshErrTail: dshErr.slice(-1000) }, null, 2),
      )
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
        const configPage = document.querySelector('[data-dcp-config-page]')
        const hostConfig = document.querySelector('[data-plugin-config]')
        return {
          ok: !configPage && !hostConfig,
          step: 'assert',
          navigated: true,
          packageName: card.getAttribute('data-plugin-package'),
          detailName: (detail.querySelector('[data-plugin-name]').textContent || '').trim(),
          hasConfigPage: Boolean(configPage),
          hasHostConfig: Boolean(hostConfig),
        }
      })()`
      const pluginsProbeRes = await cdp.call('Runtime.evaluate', { expression: pluginsProbeExpr, awaitPromise: true, returnByValue: true })
      const pluginsProbe = pluginsProbeRes?.result?.value
      if (!pluginsProbe) {
        fail(
          'Plugins probe did not return a result',
          JSON.stringify({ pluginsProbeRes, exceptions: cdp.exceptions, dshErrTail: dshErr.slice(-800) }, null, 2),
        )
      } else if (!pluginsProbe.ok && pluginsProbe.step !== 'assert') {
        fail(
          `Plugins probe failed at step "${pluginsProbe.step}": ${pluginsProbe.reason}`,
          JSON.stringify({ pluginsProbe, exceptions: cdp.exceptions, dshErrTail: dshErr.slice(-800) }, null, 2),
        )
      } else if (pluginsProbe.hasConfigPage || pluginsProbe.hasHostConfig) {
        fail(
          'Plugins package detail must not render config surfaces ([data-dcp-config-page] / [data-plugin-config])',
          JSON.stringify(pluginsProbe, null, 2),
        )
      } else {
        console.log(`smoke-web-ui: OK (url=${webUrl}, stats=${lastProbe.hasStats}, persisted roundInterval=35, pluginsPageChecked=true, pluginsProbe=${JSON.stringify(pluginsProbe)})`)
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
