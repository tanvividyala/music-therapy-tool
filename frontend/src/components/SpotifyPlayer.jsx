// FR-4: Spotify embed driven by Spotify's iFrame API, so the guided session
// can move to the next track by itself when one finishes (a plain embed
// iframe gives no "ended" signal). One controller is kept for the whole
// session; a track change loads the new track into it and keeps playing if
// the last one was playing.
// https://developer.spotify.com/documentation/embeds/references/iframe-api
import { useEffect, useRef } from 'react'

const API_SRC = 'https://open.spotify.com/embed/iframe-api/v1'
let apiPromise = null

/** Loads Spotify's iFrame API once; resolves to its IFrameAPI object. */
function loadApi() {
  if (apiPromise) return apiPromise
  apiPromise = new Promise((resolve) => {
    window.onSpotifyIframeApiReady = (IFrameAPI) => resolve(IFrameAPI)
    const script = document.createElement('script')
    script.src = API_SRC
    script.async = true
    document.body.appendChild(script)
  })
  return apiPromise
}

// Treat the track as finished this close to its end (playback_update fires
// about once a second, so the last update can land just short of the end).
const END_SLACK_MS = 1500

export default function SpotifyPlayer({ spotifyId, title, onEnded }) {
  const host = useRef(null)
  const controller = useRef(null)
  const playing = useRef(false) // was the last track playing (so the next one should start)
  const ended = useRef(null) // spotifyId already reported as ended
  const current = useRef(spotifyId)
  const onEndedRef = useRef(onEnded)
  onEndedRef.current = onEnded
  current.current = spotifyId

  // Create the controller once.
  useEffect(() => {
    let cancelled = false
    loadApi().then((IFrameAPI) => {
      if (cancelled || !host.current) return
      IFrameAPI.createController(host.current, { uri: `spotify:track:${current.current}`, width: '100%', height: 152 }, (c) => {
        if (cancelled) return c.destroy?.()
        controller.current = c
        c.addListener('ready', () => {
          if (playing.current) c.play()
        })
        c.addListener('playback_update', (e) => {
          const { isPaused, position, duration } = e.data || {}
          if (!isPaused) playing.current = true
          // A pause by the user mid-track stops the auto-play of the next one.
          else if (duration && position < duration - END_SLACK_MS) playing.current = false
          if (duration > 0 && position >= duration - END_SLACK_MS && ended.current !== current.current) {
            ended.current = current.current
            onEndedRef.current?.()
          }
        })
      })
    })
    return () => {
      cancelled = true
      controller.current?.destroy?.()
      controller.current = null
    }
  }, [])

  // Track changed: load it into the same controller ('ready' then plays it if
  // the previous track was playing).
  useEffect(() => {
    const c = controller.current
    if (!c) return
    c.loadUri(`spotify:track:${spotifyId}`)
    // Some embed versions don't send 'ready' again after loadUri: start it anyway.
    const t = setTimeout(() => { if (playing.current) c.play() }, 1200)
    return () => clearTimeout(t)
  }, [spotifyId])

  return (
    <div className="player" title={`Spotify player: ${title}`}>
      <div ref={host} />
    </div>
  )
}
