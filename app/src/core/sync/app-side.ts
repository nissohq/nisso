import fs from 'node:fs'
import type { AppsService } from '../../main/apps/service'
import type { ProjectStore } from '../../main/projects/store'
import { recordHash, type AppRecord, type AppSide } from './apps-sync'
import { localTree, type Tree } from './tree'

/** This machine's published apps, for the sync. */
export function localApps(o: { apps: Pick<AppsService, 'store' | 'removeApp'>; projects: Pick<ProjectStore, 'projectOf' | 'link' | 'linksOf' | 'get'> }): AppSide {
  const { store } = o.apps
  const ref = (slug: string) => ({ kind: 'app' as const, key: slug })
  const record = (slug: string): AppRecord | null => {
    const app = store.get(slug)
    return app ? { app, project: o.projects.projectOf(ref(slug)) } : null
  }
  const stands = (slug: string, expect: string | null) => (): boolean => {
    const r = record(slug)
    return (r ? recordHash(r) : null) === expect
  }
  return {
    records: async () => ({ records: store.list().map((app) => ({ app, project: o.projects.projectOf(ref(app.slug)) })), removed: store.removedSlugs() }),
    async put(rec, expect) {
      // The project comes with the bots' settings, which may take one more pass.
      if (rec.project && !o.projects.get(rec.project)) return false
      if (!(await store.put(rec.app, stands(rec.app.slug, expect)))) return false
      if (o.projects.projectOf(ref(rec.app.slug)) !== rec.project) o.projects.link(ref(rec.app.slug), rec.project)
      return true
    },
    renumber: (slug, from, to, expect) => store.renumber(slug, from, to, stands(slug, expect)),
    async rename(slug, to, expect) {
      const project = o.projects.projectOf(ref(slug))
      if (!(await store.readdress(slug, to, stands(slug, expect)))) return false
      if (project) (o.projects.link(ref(slug), null), o.projects.link(ref(to), project))
      return true
    },
    async remove(slug, expect) {
      if (!stands(slug, expect)()) return record(slug) === null
      await o.apps.removeApp(slug)
      return true
    },
    clear: (slug, n) => store.clearVersion(slug, n)
  }
}

/** The folder of the published apps' versions. */
export function appsTree(o: { machine: string; dir: string; cacheFile: string }): Tree {
  return localTree({
    machine: o.machine,
    root: () => {
      fs.mkdirSync(o.dir, { recursive: true, mode: 0o700 })
      return o.dir
    },
    cacheFile: o.cacheFile,
    // An app is its files, all of them.
    all: true,
    limits: { files: 100_000 },
    // Nothing is trashed there: an app goes with its record.
    trash: async () => {
      throw new Error('apps are not trashed file by file')
    }
  })
}
