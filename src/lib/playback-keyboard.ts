import { useEffect, type RefObject } from 'react'

const controls =
  'input, textarea, select, button, a[href], summary, video[controls], audio[controls], ' +
  '[contenteditable]:not([contenteditable="false"]), [role~="button"], [role~="checkbox"], ' +
  '[role~="combobox"], [role~="link"], [role~="listbox"], [role~="menuitem"], ' +
  '[role~="menuitemcheckbox"], [role~="menuitemradio"], [role~="option"], [role~="radio"], ' +
  '[role~="slider"], [role~="spinbutton"], [role~="switch"], [role~="tab"], [role~="textbox"]'
const volumeStep = 0.05

export function handlePlaybackKey(
  event: KeyboardEvent,
  toggle: () => void,
  adjustVolume: (delta: number) => void,
) {
  const { key } = event
  if (
    (key !== ' ' && key !== 'ArrowUp' && key !== 'ArrowDown') ||
    event.defaultPrevented ||
    event.repeat ||
    event.ctrlKey ||
    event.altKey ||
    event.metaKey ||
    event.isComposing ||
    event.composedPath().some((target) => (target as Element).matches?.(controls))
  )
    return

  event.preventDefault()
  if (key === ' ') toggle()
  else adjustVolume(key === 'ArrowUp' ? volumeStep : -volumeStep)
}

export function usePlaybackKeys(
  video: RefObject<HTMLVideoElement | null>,
  enabled: boolean,
  toggleTimeshift?: (paused: boolean) => void,
) {
  useEffect(() => {
    if (!enabled) return
    const keydown = (event: KeyboardEvent) => {
      const player = video.current
      if (!player || player.readyState === 0 || player.ended) return
      handlePlaybackKey(
        event,
        () => {
          if (toggleTimeshift) toggleTimeshift(player.paused)
          else if (player.paused) void player.play().catch(() => {})
          else player.pause()
        },
        (delta) => {
          if (player.muted && delta < 0) return
          player.volume = Math.min(1, Math.max(0, (player.muted ? 0 : player.volume) + delta))
          player.muted = false
        },
      )
    }
    document.addEventListener('keydown', keydown)
    return () => document.removeEventListener('keydown', keydown)
  }, [enabled, toggleTimeshift, video])
}
