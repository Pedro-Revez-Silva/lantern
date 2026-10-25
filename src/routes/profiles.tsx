import { createFileRoute } from '@tanstack/react-router'
import { ProfilePicker } from '../components/auth'
export const Route = createFileRoute('/profiles')({ component: ProfilePicker })
