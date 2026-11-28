// Layout and accessibility invariants on every public page, at each Playwright project's screen size
// (phone and desktop). Deterministic DOM checks, not pixel diffs: a pixel diff only says "changed", these say
// what is wrong. Pages come from quality/pages.json. Installed by the quality kit (`qk init`).
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import AxeBuilder from '@axe-core/playwright'
import { expect, type Page, test } from '@playwright/test'

/** `signedIn`: visit after the login in pages.json's `login` (screens behind a login redirect otherwise). */
type PageEntry = { path: string; name: string; signedIn?: boolean }
/** A login form filled by its labels, e.g. { path: '/login', fields: { Email: 'a@example.com', Password: 'x' }, submit: 'Sign in' }; a fake local user only. */
type Login = { path: string; fields: Record<string, string>; submit: string }
// From the repo root (where Playwright runs), so the spec works at any folder depth and in an ESM package.
const pages = JSON.parse(readFileSync(join(process.cwd(), 'quality', 'pages.json'), 'utf8')) as {
  pages: PageEntry[]
  login?: Login
  /** axe rule ids allowed to fail today, per page path; the list may only shrink */
  axeKnown?: Record<string, string[]>
}

/** Everything visible that sticks out of the screen sideways, or hides its own text behind a cut edge. */
function layoutProblems(page: Page) {
  return page.evaluate(() => {
    const width = document.documentElement.clientWidth
    const problems: string[] = []
    const label = (el: Element) => {
      const id = el.id ? `#${el.id}` : ''
      const cls = typeof el.className === 'string' && el.className ? `.${el.className.trim().split(/\s+/).slice(0, 2).join('.')}` : ''
      const text = (el.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 40)
      return `<${el.tagName.toLowerCase()}${id}${cls}> "${text}"`
    }
    // An ancestor that scrolls or clips sideways owns its overflow (a carousel, a code block).
    const contained = (el: Element) => {
      for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
        const o = getComputedStyle(p).overflowX
        if (o === 'auto' || o === 'scroll' || o === 'hidden' || o === 'clip') return true
      }
      return false
    }
    if (document.documentElement.scrollWidth > width + 1)
      problems.push(`page scrolls sideways: ${document.documentElement.scrollWidth}px wide on a ${width}px screen`)
    for (const el of document.body.querySelectorAll('*')) {
      const style = getComputedStyle(el)
      if (style.visibility === 'hidden' || style.display === 'none' || style.position === 'fixed') continue
      const box = el.getBoundingClientRect()
      if (box.width === 0 || box.height === 0) continue
      if ((box.right > width + 1 || box.left < -1) && !contained(el))
        problems.push(`sticks out of the screen (${Math.round(box.left)}..${Math.round(box.right)}px): ${label(el)}`)
      const ownText = [...el.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && n.textContent?.trim())
      const clips = style.overflowX === 'hidden' || style.overflowX === 'clip'
      if (ownText && clips && el.scrollWidth > el.clientWidth + 1 && style.textOverflow !== 'ellipsis')
        problems.push(`text cut off without an ellipsis: ${label(el)}`)
    }
    return problems.slice(0, 20)
  })
}

for (const entry of pages.pages) {
  test(`layout and accessibility: ${entry.name}`, async ({ page }) => {
    const errors: string[] = []
    page.on('pageerror', (e) => errors.push(e.message))
    if (entry.signedIn) {
      const login = pages.login
      if (!login) throw new Error(`${entry.path} is signedIn but quality/pages.json has no login`)
      await page.goto(login.path)
      for (const [label, value] of Object.entries(login.fields)) await page.getByLabel(label).fill(value)
      await page.getByRole('button', { name: login.submit, exact: true }).click()
      await expect(page).not.toHaveURL(new RegExp(`${login.path}$`))
    }
    await page.goto(entry.path)
    await page.waitForLoadState('networkidle')
    // A page that redirects (to the login, say) would test the login again under another name.
    expect(new URL(page.url()).pathname, 'the page redirected; list where it lands, or log in first').toBe(entry.path)
    await page.evaluate(() => document.fonts.ready)

    expect(await layoutProblems(page), 'layout problems').toEqual([])
    expect(errors, 'uncaught errors in the page').toEqual([])

    const known = new Set(pages.axeKnown?.[entry.path] ?? [])
    const { violations } = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa']).analyze()
    const serious = violations
      .filter((v) => (v.impact === 'serious' || v.impact === 'critical') && !known.has(v.id))
      .map((v) => `${v.id} (${v.impact}): ${v.help} — ${v.nodes.length}× e.g. ${v.nodes[0]?.target.join(' ')}`)
    expect(serious, 'serious accessibility problems (axe)').toEqual([])
  })
}
