import { createFileRoute } from '@tanstack/react-router'
import { AuthScreen } from '../components/auth'
export const Route = createFileRoute('/signin')({ component: AuthScreen })
