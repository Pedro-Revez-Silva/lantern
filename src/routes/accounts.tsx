import { createFileRoute } from '@tanstack/react-router'
import { AccountsPage } from '../components/access'
export const Route = createFileRoute('/accounts')({ component: AccountsPage })
