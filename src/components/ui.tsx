import { useEffect, useId, useRef, type ReactNode } from 'react'
import { Flame, LoaderCircle, X } from 'lucide-react'
import { Link } from '@tanstack/react-router'
import type { Profile } from '../lib/types'

export function Brand() {
  return (
    <Link to="/" className="brand" aria-label="Lantern home">
      <span className="brand-mark">
        <Flame size={25} strokeWidth={1.8} />
      </span>
      <span>
        lantern<span className="brand-dot">.</span>
      </span>
    </Link>
  )
}
export function Avatar({
  profile,
  size = 'small',
}: {
  profile: Pick<Profile, 'avatar' | 'name'>
  size?: 'small' | 'large' | 'medium'
}) {
  return (
    <span className={`avatar avatar-${profile.avatar} avatar-${size}`} aria-hidden="true">
      <span className="avatar-eyes">
        <i />
        <i />
      </span>
      <span className="avatar-smile" />
    </span>
  )
}
export function Loading({ message = 'Finding your next good watch…' }: { message?: string }) {
  return (
    <div className="loading-state">
      <LoaderCircle className="spin" size={24} />
      <p>{message}</p>
    </div>
  )
}
export function ErrorState({ error, retry }: { error: Error; retry?: () => void }) {
  return (
    <div className="empty-state">
      <h2>Something interrupted the evening.</h2>
      <p>{error.message}</p>
      {retry && (
        <button className="button secondary" onClick={retry}>
          Try again
        </button>
      )}
    </div>
  )
}
export function Empty({
  title,
  description,
  children,
}: {
  title: string
  description: string
  children?: ReactNode
}) {
  return (
    <div className="empty-state">
      <span className="empty-spark">✦</span>
      <h2>{title}</h2>
      <p>{description}</p>
      {children}
    </div>
  )
}
export function Modal({
  title,
  children,
  onClose,
  dismissible = true,
  wide = false,
  initialFocusRef,
}: {
  title: string
  children: ReactNode
  onClose: () => void
  dismissible?: boolean
  wide?: boolean
  initialFocusRef?: { readonly current: HTMLElement | null }
}) {
  const ref = useRef<HTMLDialogElement>(null),
    label = useId()
  useEffect(() => {
    const previous = document.activeElement as HTMLElement
    const dialog = ref.current
    dialog?.showModal()
    initialFocusRef?.current?.focus()
    return () => {
      dialog?.close()
      if (previous?.isConnected) previous.focus()
    }
  }, [initialFocusRef])
  return (
    <dialog
      ref={ref}
      className={`modal ${wide ? 'modal-wide' : ''}`}
      aria-labelledby={label}
      onCancel={(event) => {
        event.preventDefault()
        if (dismissible) onClose()
      }}
      onClick={(e) => {
        if (dismissible && e.target === e.currentTarget) {
          const r = e.currentTarget.getBoundingClientRect()
          if (
            e.clientX < r.left ||
            e.clientX > r.right ||
            e.clientY < r.top ||
            e.clientY > r.bottom
          )
            onClose()
        }
      }}
    >
      <div className="modal-heading">
        <h2 id={label}>{title}</h2>
        <button
          className="icon-button"
          aria-label="Close dialog"
          disabled={!dismissible}
          onClick={onClose}
        >
          <X size={20} />
        </button>
      </div>
      {children}
    </dialog>
  )
}
export function timeLabel(seconds: number) {
  const minutes = Math.round(seconds / 60)
  return minutes < 1 ? `${Math.max(0, Math.round(seconds))} sec` : `${minutes} min`
}
export function clock(seconds: number) {
  if (!Number.isFinite(seconds)) return '0:00'
  const s = Math.max(0, Math.floor(seconds))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}
