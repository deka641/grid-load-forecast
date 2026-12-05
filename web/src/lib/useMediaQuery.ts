import { useCallback, useSyncExternalStore } from 'react'

/**
 * Whether the media query matches, kept up to date when it changes. False where the browser
 * has no matchMedia (as in the unit tests). Read during render, so the first frame already
 * has the right answer.
 */
export function useMediaQuery(query: string): boolean {
  const subscribe = useCallback(
    (onChange: () => void) => {
      if (typeof window.matchMedia !== 'function') {
        return () => undefined
      }
      const media = window.matchMedia(query)
      media.addEventListener('change', onChange)
      return () => {
        media.removeEventListener('change', onChange)
      }
    },
    [query],
  )
  const matches = useCallback(
    () => typeof window.matchMedia === 'function' && window.matchMedia(query).matches,
    [query],
  )
  return useSyncExternalStore(subscribe, matches, () => false)
}
