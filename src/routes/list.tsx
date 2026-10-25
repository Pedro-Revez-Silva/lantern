import { createFileRoute } from '@tanstack/react-router'
import { ListPage } from '../components/pages'
export const Route = createFileRoute('/list')({ component: ListPage })
