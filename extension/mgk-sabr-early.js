/**
 * Records the YouTube player's media requests from the moment the page starts.
 *
 * The audio download replays one of the player's own `videoplayback` requests.
 * Which one matters enormously: the response to the *first* request carries the
 * init segment — the codec and track metadata, sent once per format per session
 * — and a request captured later declares the format already initialised, so the
 * server rightly declines to send it again. Replaying a late request yields
 * every byte of audio in a file that will not play.
 *
 * The injectable that normally does this capture is a ~900KB script, and it does
 * not finish loading until roughly two seconds in. Measured on real pages: the
 * hook installed at 2039ms and the first request it could see arrived at 6036ms,
 * with the position-0 request long gone. This runs at document_start instead,
 * ahead of the player, and hands what it buffered to the injectable when that
 * arrives.
 *
 * Plain classic script on purpose: bundled content scripts are rewritten into a
 * dynamic-import loader, which does not work in the page's world and would be
 * too late here regardless.
 */
;(() => {
  if (window.__mgkSabrEarly) return

  // The audio-capture fallback opens hidden windows that play a video muted at
  // 16x while its audio is recorded out of the media buffer. Nothing here
  // belongs in one: no download will ever be requested from them, so the
  // injectable never arrives to collect what this buffers, and the megabytes it
  // would hold land on the tier that only runs once everything else has failed.
  //
  // Checked in three places, and the order matters: YouTube strips unknown
  // query params from the address bar while the player starts up, so `location`
  // alone is unreliable even at document_start. The Performance navigation
  // entry keeps the URL the document was actually loaded with. Same test as
  // `getHasUrlMarker`, inlined because a classic script has no imports.
  const WORKER_MARKER = 'audiodl'
  const isExtensionDrivenPage = () => {
    if (new URLSearchParams(location.search).has(WORKER_MARKER)) return true
    if (new URLSearchParams(location.hash.slice(1)).has(WORKER_MARKER)) {
      return true
    }
    try {
      const [navigation] = performance.getEntriesByType('navigation')
      const navigationUrl = navigation && navigation.name
      if (!navigationUrl) return false
      return new URL(navigationUrl).searchParams.has(WORKER_MARKER)
    } catch {
      return false
    }
  }
  if (isExtensionDrivenPage()) return

  // Buffers are bounded: this holds page memory until the injectable takes over,
  // which is a couple of seconds, and must not grow if that never happens.
  const MAX_REQUESTS = 8
  const MAX_RESPONSES = 2
  const MAX_RESPONSE_BYTES = 12 * 1024 * 1024
  // How long buffered responses are worth holding. The injectable normally
  // takes over about two seconds in; past this it either is not coming or is
  // not going to want them, and the buffer is megabytes.
  const RESPONSE_BUFFER_TTL_MS = 15000

  const originalFetch = window.fetch.bind(window)
  const requests = []
  const responses = []
  let responseBytesHeld = 0
  let onRequest
  let onResponse

  const isGoogleVideoUrl = (url) =>
    /googlevideo\.com\/(videoplayback|initplayback)/i.test(url)

  const getVideoId = () => {
    const fromQuery = new URLSearchParams(location.search).get('v')
    if (fromQuery) return fromQuery
    const live = location.pathname.match(/\/live\/([^/?#]+)/)
    return live ? live[1] : undefined
  }

  const isAdShowing = () => {
    const player = document.querySelector('#movie_player, .html5-video-player')
    return !!player && player.classList.contains('ad-showing')
  }

  const readHeaders = (input, init) => {
    const headers = new Headers(
      input instanceof Request ? input.headers : init && init.headers,
    )
    const result = {}
    headers.forEach((value, key) => {
      result[key] = value
    })
    return result
  }

  const readBody = (input, init) => {
    if (input instanceof Request) {
      if (!input.body) return Promise.resolve(undefined)
      return input
        .clone()
        .arrayBuffer()
        .then((buffer) => new Uint8Array(buffer))
    }
    const body = init && init.body
    if (!body) return Promise.resolve(undefined)
    if (body instanceof Uint8Array) return Promise.resolve(body)
    if (body instanceof ArrayBuffer) return Promise.resolve(new Uint8Array(body))
    if (body instanceof Blob) {
      return body.arrayBuffer().then((buffer) => new Uint8Array(buffer))
    }
    return Promise.resolve(undefined)
  }

  const deliverRequest = (record) => {
    if (onRequest) {
      onRequest(record)
      return
    }
    if (requests.length < MAX_REQUESTS) requests.push(record)
  }

  const deliverResponse = (record) => {
    if (onResponse) {
      onResponse(record)
      return
    }
    if (
      responses.length < MAX_RESPONSES &&
      responseBytesHeld + record.bytes.length <= MAX_RESPONSE_BYTES
    ) {
      responses.push(record)
      responseBytesHeld += record.bytes.length
    }
  }

  const stats = {
    hookInstalledAtMs: Math.round(performance.now()),
    firstRequestSeenAtMs: undefined,
    requestsSeen: 0,
    requestsSkippedDuringAd: 0,
  }

  window.fetch = function (input, init) {
    let shouldTee = false
    let videoId

    try {
      const url = input instanceof Request ? input.url : String(input)
      if (isGoogleVideoUrl(url)) {
        const method = (
          (init && init.method) ||
          (input instanceof Request ? input.method : 'GET')
        ).toUpperCase()

        if (method === 'POST') {
          videoId = getVideoId()
          stats.requestsSeen++
          if (stats.firstRequestSeenAtMs === undefined) {
            stats.firstRequestSeenAtMs = Math.round(performance.now())
          }
          const adShowing = isAdShowing()
          if (adShowing) stats.requestsSkippedDuringAd++
          if (videoId && !adShowing) {
            // Cloned synchronously, before the real fetch consumes the body.
            const headers = readHeaders(input, init)
            const credentials =
              input instanceof Request
                ? input.credentials
                : (init && init.credentials) || 'include'
            readBody(input, init)
              .then((bodyBytes) => {
                if (!bodyBytes || !bodyBytes.length) return
                // Re-checked: reading the body takes long enough for an ad to
                // begin, and a request stored then belongs to the ad.
                if (isAdShowing()) return
                deliverRequest({
                  videoId,
                  url,
                  headers,
                  credentials,
                  bodyBytes,
                  capturedAtMs: Math.round(performance.now()),
                })
              })
              .catch(() => {})
          }
          shouldTee = !!videoId && window.__mgkSabrEarly.wantsResponses
        }
      }
    } catch (err) {
      // Never let bookkeeping affect the request being made.
    }

    const responsePromise = originalFetch(input, init)

    if (shouldTee && videoId) {
      const teeVideoId = videoId
      responsePromise
        .then((response) =>
          response
            .clone()
            .arrayBuffer()
            .then((buffer) =>
              deliverResponse({
                videoId: teeVideoId,
                bytes: new Uint8Array(buffer),
              }),
            ),
        )
        .catch(() => {})
    }

    return responsePromise
  }

  window.__mgkSabrEarly = {
    originalFetch,
    stats,
    // Cleared by the consumer once it holds an init segment. Until then every
    // media response is cloned, which is only affordable for the first few.
    wantsResponses: true,
    /**
     * Hands everything buffered so far to the injectable, then streams to it
     * live. Buffers are released on handover so nothing is held twice.
     */
    consume(handleRequest, handleResponse) {
      onRequest = handleRequest
      onResponse = handleResponse
      const bufferedRequests = requests.splice(0, requests.length)
      const bufferedResponses = responses.splice(0, responses.length)
      responseBytesHeld = 0
      for (const record of bufferedRequests) handleRequest(record)
      for (const record of bufferedResponses) handleResponse(record)
    },
  }

  // Requests are kept indefinitely and responses are not. A request is a few
  // kilobytes and is what replay actually needs — holding one is what lets a
  // late handover still work. Responses are only needed for the init-segment
  // graft, which matters on the minority of videos where an ad forced the
  // usable request to be a late one.
  setTimeout(() => {
    if (onResponse) return // already handed over; the consumer decides now
    responses.length = 0
    responseBytesHeld = 0
    window.__mgkSabrEarly.wantsResponses = false
  }, RESPONSE_BUFFER_TTL_MS)
})()
