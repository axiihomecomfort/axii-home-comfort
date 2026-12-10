import { createHash } from 'node:crypto'
import { getStore } from '@netlify/blobs'
import type { DeploySucceededEvent } from '@netlify/functions'

// IndexNow key. It is public by design: search engines verify it by fetching
// https://<host>/<key>.txt, which is served from the file at the site root.
const INDEXNOW_KEY = '1895f675a15723dd194356a2039ccb4b'
const INDEXNOW_ENDPOINT = 'https://api.indexnow.org/indexnow'
const MAX_URLS_PER_REQUEST = 10000
const FETCH_CONCURRENCY = 8
const HASHES_KEY = 'page-hashes'

type PageHashes = Record<string, string>

const readSitemapUrls = (xml: string): string[] =>
  [...xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)].map((match) =>
    match[1].replace(/&amp;/g, '&'),
  )

const hashPage = async (pageUrl: string): Promise<string | null> => {
  try {
    const res = await fetch(pageUrl)
    if (!res.ok) return null
    return createHash('sha256').update(await res.text()).digest('hex')
  } catch {
    return null
  }
}

// Runs `task` over `items` with a small concurrency limit.
const mapLimited = async <T, R>(items: T[], task: (item: T) => Promise<R>): Promise<R[]> => {
  const results: R[] = new Array(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const index = next++
      results[index] = await task(items[index])
    }
  }
  await Promise.all(Array.from({ length: Math.min(FETCH_CONCURRENCY, items.length) }, worker))
  return results
}

const submit = async (host: string, urlList: string[]): Promise<boolean> => {
  let allOk = true
  for (let i = 0; i < urlList.length; i += MAX_URLS_PER_REQUEST) {
    const batch = urlList.slice(i, i + MAX_URLS_PER_REQUEST)
    const res = await fetch(INDEXNOW_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({
        host,
        key: INDEXNOW_KEY,
        keyLocation: `https://${host}/${INDEXNOW_KEY}.txt`,
        urlList: batch,
      }),
    })
    // 200 = accepted, 202 = accepted while the key is still being validated.
    if (res.status === 200 || res.status === 202) {
      console.log(`IndexNow: submitted ${batch.length} URL(s) (HTTP ${res.status})`)
    } else {
      allOk = false
      console.error(`IndexNow: submission failed (HTTP ${res.status}): ${await res.text()}`)
    }
  }
  return allOk
}

export default {
  async deploySucceeded(event: DeploySucceededEvent) {
    // Only notify search engines about the live site, never previews or branch deploys.
    if (event.deploy.context !== 'production') return

    // Read pages from this exact deploy so we compare the content that just went out.
    const deployBase = event.deploy.permalinkUrl || event.deploy.sslUrl || event.site.url

    const sitemapRes = await fetch(new URL('/sitemap.xml', deployBase))
    if (!sitemapRes.ok) {
      console.error(`IndexNow: could not read sitemap.xml (HTTP ${sitemapRes.status})`)
      return
    }

    const allUrls = readSitemapUrls(await sitemapRes.text())
    if (allUrls.length === 0) {
      console.log('IndexNow: sitemap.xml has no URLs, nothing to submit')
      return
    }

    // The canonical host is the one used in the sitemap (the custom domain).
    const host = new URL(allUrls[0]).host
    const urls = [...new Set(allUrls.filter((url) => new URL(url).host === host))]

    // Only submit pages that are new or whose content changed since the last submission.
    const store = getStore('indexnow')
    const previous = ((await store.get(HASHES_KEY, { type: 'json' })) as PageHashes | null) ?? {}

    const hashes = await mapLimited(urls, (url) => {
      const { pathname, search } = new URL(url)
      return hashPage(new URL(pathname + search, deployBase).toString())
    })

    const current: PageHashes = {}
    const changed: string[] = []
    urls.forEach((url, i) => {
      const hash = hashes[i]
      // If a page couldn't be read, submit it anyway and don't record a hash,
      // so it is checked again on the next deploy.
      if (hash === null) {
        changed.push(url)
        return
      }
      current[url] = hash
      if (previous[url] !== hash) changed.push(url)
    })

    if (changed.length === 0) {
      console.log('IndexNow: no page changes detected, nothing to submit')
      return
    }

    if (await submit(host, changed)) {
      await store.setJSON(HASHES_KEY, current)
    }
  },
}
