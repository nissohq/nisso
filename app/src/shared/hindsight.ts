/** Hindsight memory server types: aliases of the provider-neutral memory-view types (kept for older imports). */
import type { MemBank, MemBucket, MemEntity, MemGraph, MemGraphEdge, MemGraphNode, MemItem, MemPage, MemStats } from './memory-view'

export type FactType = 'world' | 'experience' | 'observation'
/** Hindsight's fact types in display order. */
export const FACT_TYPES: readonly FactType[] = ['world', 'experience', 'observation']

/** @deprecated use MemBank */
export type HsBank = MemBank
/** @deprecated use MemStats (byType keyed by fact type) */
export type HsStats = MemStats
/** @deprecated use MemBucket (counts keyed by fact type) */
export type HsBucket = MemBucket
/** @deprecated use MemGraphNode */
export type HsGraphNode = MemGraphNode
/** @deprecated use MemGraphEdge */
export type HsGraphEdge = MemGraphEdge
/** @deprecated use MemGraph */
export type HsGraph = MemGraph
/** @deprecated use MemEntity */
export type HsEntity = MemEntity
/** @deprecated use MemItem */
export type HsMemory = MemItem
/** @deprecated use MemPage */
export type HsMemoryPage = MemPage
