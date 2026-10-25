import { useEffect } from 'react'

// Spatial navigation for keyboard/remotes. Native video controls and text inputs keep their own keys.
export function useSpatialNavigation() {
  useEffect(() => {
    const move = (event: KeyboardEvent) => {
      if (
        !['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.key) ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey
      )
        return
      const current = document.activeElement as HTMLElement | null
      if (
        current?.matches('input,textarea,select,video,[contenteditable=true]') ||
        current?.closest('.player-page')
      )
        return
      const dialog = document.querySelector('dialog[open]')
      const scope = dialog ?? document
      const items = Array.from(
        scope.querySelectorAll<HTMLElement>(
          'button:not(:disabled),a[href],input,select,[tabindex="0"]',
        ),
      ).filter((el) => el.getBoundingClientRect().width > 0 && !el.closest('[inert]'))
      if (!items.length) return
      if (!current || current === document.body) {
        event.preventDefault()
        items[0].focus()
        return
      }
      const rect = current.getBoundingClientRect(),
        x = rect.x + rect.width / 2,
        y = rect.y + rect.height / 2
      const horizontal = event.key === 'ArrowLeft' || event.key === 'ArrowRight',
        positive = event.key === 'ArrowRight' || event.key === 'ArrowDown'
      const candidates = items
        .filter((el) => el !== current)
        .map((el) => {
          const r = el.getBoundingClientRect(),
            dx = r.x + r.width / 2 - x,
            dy = r.y + r.height / 2 - y
          const main = horizontal ? dx : dy,
            cross = horizontal ? dy : dx
          return { el, main, cross, score: Math.abs(main) + Math.abs(cross) * 2.5 }
        })
        .filter((c) => (positive ? c.main > 4 : c.main < -4))
        .sort((a, b) => a.score - b.score)
      if (candidates[0]) {
        event.preventDefault()
        candidates[0].el.focus({ preventScroll: true })
        candidates[0].el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'auto' })
      }
    }
    window.addEventListener('keydown', move)
    return () => window.removeEventListener('keydown', move)
  }, [])
}
