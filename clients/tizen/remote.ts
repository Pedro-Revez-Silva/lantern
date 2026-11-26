export const mediaKeys = [
  'MediaPlay',
  'MediaPause',
  'MediaPlayPause',
  'MediaStop',
  'MediaFastForward',
  'MediaRewind',
]
export function remoteAction(keyCode: number) {
  return (
    (
      {
        10009: 'back',
        27: 'back',
        415: 'play',
        19: 'pause',
        10252: 'toggle',
        413: 'stop',
        417: 'forward',
        412: 'rewind',
      } as Record<number, string>
    )[keyCode] ?? null
  )
}
export const textControl = 'input:not([type="checkbox"]):not([type="radio"]),textarea,select'
// Text fields keep Left/Right for the caret. Up/Down leave a single-line field,
// and leave a textarea only from its first/last caret position.
export function leavesTextControl(direction: string, element: Element | null) {
  if (!element || !['ArrowUp', 'ArrowDown'].includes(direction)) return false
  const field = element as HTMLInputElement | HTMLTextAreaElement
  if (element.matches('textarea'))
    return direction === 'ArrowUp'
      ? (field.selectionStart ?? 0) === 0
      : (field.selectionEnd ?? field.value.length) >= field.value.length
  return element.matches('input:not([type="checkbox"]):not([type="radio"])')
}
export function moveFocus(direction: string, document: Document, fromTextControl = false) {
  const current = document.activeElement as HTMLElement | null
  if (!fromTextControl && current?.matches(textControl)) return
  const scope = document.querySelector('dialog[open]') ?? document
  const items = Array.from(
    scope.querySelectorAll<HTMLElement>(
      'button:not(:disabled),a[href],input:not(:disabled),select:not(:disabled),textarea:not(:disabled)',
    ),
  ).filter((el) => el.getBoundingClientRect().width > 0 && !el.closest('[hidden]'))
  if (!current || current === document.body) {
    items[0]?.focus()
    return
  }
  const from = current.getBoundingClientRect(),
    horizontal = ['ArrowLeft', 'ArrowRight'].includes(direction)
  const positive = ['ArrowRight', 'ArrowDown'].includes(direction)
  const next = items
    .filter((el) => el !== current)
    .map((el) => {
      const rect = el.getBoundingClientRect(),
        dx = rect.left + rect.width / 2 - from.left - from.width / 2,
        dy = rect.top + rect.height / 2 - from.top - from.height / 2,
        main = horizontal ? dx : dy,
        cross = horizontal ? dy : dx
      return { el, main, score: Math.abs(main) + Math.abs(cross) * 2.5 }
    })
    .filter((item) => (positive ? item.main > 4 : item.main < -4))
    .sort((a, b) => a.score - b.score)[0]
  if (next) {
    next.el.focus()
    next.el.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }
}
