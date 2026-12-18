const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const MAX_REDIRECTS = 3
type JmapFetch = (input: string, init: RequestInit) => Promise<Response>

export const isJmapUrlOnOrigin = (url: URL, origin: string): boolean =>
  (url.protocol === 'http:' || url.protocol === 'https:') &&
  url.origin === origin &&
  url.username === '' &&
  url.password === ''

// Follow same-origin redirects explicitly. A 307 or 308 can forward the POST
// body even if fetch strips Authorization on a cross-origin redirect.
export const fetchJmapOnOrigin = async (
  input: string,
  init: RequestInit,
  fetchImpl: JmapFetch = fetch
): Promise<Response> => {
  let url = new URL(input)
  const { origin } = url
  if (!isJmapUrlOnOrigin(url, origin)) {
    throw new Error('invalid JMAP request URL')
  }

  let request = init
  for (let redirects = 0; ; redirects++) {
    const response = await fetchImpl(url.href, { ...request, redirect: 'manual' })
    if (!REDIRECT_STATUSES.has(response.status)) {
      return response
    }
    const location = response.headers.get('location')
    await response.body?.cancel()
    if (!location || redirects === MAX_REDIRECTS) {
      throw new Error('invalid JMAP redirect chain')
    }
    url = new URL(location, url)
    if (!isJmapUrlOnOrigin(url, origin)) {
      throw new Error('JMAP redirect must stay on the configured origin')
    }

    const method = request.method ?? 'GET'
    if (
      ((response.status === 301 || response.status === 302) && method === 'POST') ||
      (response.status === 303 && method !== 'GET' && method !== 'HEAD')
    ) {
      const headers = new Headers(request.headers)
      headers.delete('content-type')
      headers.delete('content-length')
      request = { ...request, body: null, headers, method: 'GET' }
    }
  }
}
