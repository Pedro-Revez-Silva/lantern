import { useEffect } from 'react'

// Spatial navigation for keyboard/remotes. Native video controls and text inputs keep their own keys.
export function useSpatialNavigation() {
  useEffect(() => {
    const railMemory = new WeakMap<Element, HTMLElement>()
    const remember = (event: FocusEvent) => {
      const target = event.target as HTMLElement | null
      const rail = target?.closest?.('.media-rail')
      if (rail && target) railMemory.set(rail, target)
    }
    const escapeRadioRow = (event: KeyboardEvent) => {
      if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
      const group = (event.target as HTMLElement | null)?.closest?.(
        '[data-slot="segmented-control"][aria-orientation="horizontal"]',
      )
      if (!group) return
      event.stopPropagation()
      move(event, true)
    }
    const move = (event: KeyboardEvent, forced = false) => {
      if (
        !['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.key) ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        (event.defaultPrevented && !forced)
      )
        return
      const current = document.activeElement as HTMLElement | null
      if (
        current?.matches('input,textarea,select,video,[contenteditable=true]') ||
        current?.closest('.player-page')
      )
        return
      if (current?.closest('[data-slot="select-content"],[data-slot="menu-content"]')) return
      const dialog = document.querySelector('dialog[open],[data-slot="dialog-content"][data-open]')
      const scope = dialog ?? document
      const items = Array.from(
        scope.querySelectorAll<HTMLElement>(
          'button:not(:disabled),a[href],input,select,[tabindex="0"]',
        ),
      ).filter(
        (el) =>
          el.getBoundingClientRect().width > 0 &&
          !el.closest('[inert]') &&
          el.tabIndex >= 0 &&
          el.getAttribute('aria-hidden') !== 'true',
      )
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
        const rail = candidates[0].el.closest('.media-rail')
        const remembered =
          !horizontal && rail && rail !== current.closest('.media-rail')
            ? railMemory.get(rail)
            : null
        const target = remembered?.isConnected ? remembered : candidates[0].el
        target.focus({ preventScroll: true })
        target.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'auto' })
      }
    }
    const onKey = (event: KeyboardEvent) => move(event)
    window.addEventListener('focusin', remember)
    window.addEventListener('keydown', escapeRadioRow, true)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('focusin', remember)
      window.removeEventListener('keydown', escapeRadioRow, true)
      window.removeEventListener('keydown', onKey)
    }
  }, [])
}
