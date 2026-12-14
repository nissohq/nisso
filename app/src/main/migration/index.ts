// The switchover from the legacy identity's userData (29). The identity guard (shared/identity.test.ts) looks for
// this file: a renamed identity is only allowed once the copy-only migration exists.
export { DROP_AFTER_COPY, EXCLUDE_TOP, IN_PROGRESS, MARKER, migrateUserData, needsMigration, readMarker, type MigrationMarker } from './copy'
export { OLD_APP_PORTS, isPidAlive, oldAppRunning, portBusy } from './old-app'
