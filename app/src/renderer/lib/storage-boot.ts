// Imported first by both entries, for its effect: other modules read their stored state while they load.
import { migrateStorage } from './storage-migration'

let storage: Storage | null = null
try {
  storage = window.localStorage
} catch {
  /* storage is blocked */
}
migrateStorage(storage)
