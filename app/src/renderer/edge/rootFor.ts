import type { ComponentType } from 'react'
import { App } from '../App'
import './edge.css'
import { EdgeTab } from './EdgeTab'
import { EdgeWindow } from './EdgeWindow'

const VIEWS: Record<string, ComponentType> = { 'edge-tab': EdgeTab, 'edge-chat': EdgeWindow }

/** Nisso's own window, or one of the two at the side of the screen. */
export function rootFor(search: string): ComponentType {
  return VIEWS[new URLSearchParams(search).get('view') ?? ''] ?? App
}
