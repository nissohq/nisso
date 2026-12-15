import { Calendar, FileText, type LucideIcon } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import type { CronJob } from '../../../shared/cron'
import type { DocEntry, DocListing } from '../../../shared/docs'
import type { Place } from '../../../shared/files'
import type { Lang } from '../../../shared/i18n'
import { visibleText, type ProjectView } from '../../../shared/projects'
import { scheduleText } from '../../cron/cronText'
import { writeCronJob } from '../../cron/cronUtil'
import { useT } from '../../i18n/I18nProvider'
import { articleOf } from '../../projects/article'
import { useProjects } from '../../projects/useProjects'
import { useNav } from '../../shell/Nav'
import { basename } from '../../viewers/paths'
import { useChatContext, useStranger } from '../context'
import type { MadeJob, Results } from '../results'
import { useListed } from '../useListed'
import { AttachmentStrip } from './AttachmentStrip'
import '../../projects/projects.css'

type OnFound = (path: string, isFound: boolean) => void

/**
 * The documents and scheduled jobs that the bot made in this answer, then the other files of its calls. A document also
 * stays among those until its card can open it.
 */
export function ResultCards({ results: { docs, jobs }, parts }: { results: Results; parts: Parameters<typeof AttachmentStrip>[0]['parts'] }) {
  const stranger = useStranger()
  const [found, setFound] = useState<readonly string[]>([])
  const onFound = useCallback<OnFound>((path, isFound) => setFound((old) => (old.includes(path) === isFound ? old : isFound ? [...old, path] : old.filter((x) => x !== path))), [])
  return (
    <>
      {docs.map((path) => (stranger ? <StrangersDoc key={path} path={path} /> : <DocCard key={path} path={path} onFound={onFound} />))}
      {jobs.map((job) => (stranger ? <StrangersJob key={job.id} job={job} /> : <JobCard key={job.id} job={job} />))}
      <AttachmentStrip parts={parts} shown={found} />
    </>
  )
}

/** `onOpen` is left out of what is not there, or cannot be opened here. */
function Card({ icon: Icon, name, about, onOpen }: { icon: LucideIcon; name: string; about: string; onOpen?: () => void }) {
  const { t } = useT()
  // The bot chose the name.
  const shown = visibleText(name)
  return (
    <div className="pj-result" role="group" aria-label={shown}>
      <Icon size={18} strokeWidth={1.8} aria-hidden="true" />
      <div className="pj-result-text">
        <span className="pj-result-name" title={shown}>{shown}</span>
        <span className="pj-result-about">{visibleText(about)}</span>
      </div>
      {onOpen && <button type="button" className="pj-prop-btn" onClick={onOpen}>{t('projects.result.open')}</button>}
    </div>
  )
}

const inProject = (p: ProjectView) => ({ the: articleOf(p.name), project: p.name })

const folderOf = (path: string): string => path.slice(0, path.lastIndexOf('/'))
const isInside = (path: string, dir: string): boolean => path.startsWith(`${dir.replace(/\/$/, '')}/`) && !path.slice(dir.length).split('/').some((x) => x.startsWith('.'))

const always = (): boolean => true

/** Null: it is not there, or that is not known yet. `rev`: a list from before is not taken. */
function useDoc(path: string | null, rev = ''): DocEntry | null {
  const dir = folderOf(path ?? '')
  const isIt = (e: DocEntry): boolean => e.path.normalize('NFC') === path?.normalize('NFC')
  const list = useListed<DocListing>(path === null ? null : `docs:${dir}#${rev}`, () => window.nisso.docsList(dir, false), (l) => l.entries.some(isIt))
  return list?.entries.find(isIt) ?? null
}

function DocCard({ path, onFound }: { path: string; onFound: OnFound }) {
  const { t } = useT()
  const nav = useNav()
  const { enabled, projects, movedDoc } = useProjects()
  const places = useListed<Place[]>('places', () => window.nisso.docsPlaces(), always)
  const isOurs = !!places?.some((p) => isInside(path, p.path))
  // The projects' folders are in the first of the owner's places.
  const root = places?.[0]?.path.replace(/\/$/, '') ?? ''
  const moved = isOurs && isInside(path, root) ? movedDoc(path.slice(root.length + 1)) : null
  const here = useDoc(isOurs ? path : null, moved?.rev)
  const there = useDoc(moved && `${root}/${moved.path}`, moved?.rev)
  const found = here ?? there
  const at = found?.path ?? path
  const isFound = found !== null
  useEffect(() => onFound(path, isFound), [onFound, path, isFound])
  const project = enabled && isOurs ? projects.filter((p) => isInside(at, `${root}/${p.folder}`)).sort((a, b) => b.folder.length - a.folder.length)[0] : undefined
  return (
    <Card
      icon={FileText}
      name={found?.title || basename(path)}
      about={project ? t('projects.result.docIn', inProject(project)) : t('projects.result.doc')}
      onOpen={found ? () => nav.openFile(at) : undefined}
    />
  )
}

const CRON = /^\S+( \S+){4}$/

/** In words; the job as it is now goes before what the tool said of it. */
function useSchedule(): (made: MadeJob, job?: CronJob) => string {
  const { t, i18n } = useT()
  return ({ schedule }, job) => {
    const said = { schedule: { kind: CRON.test(schedule) ? 'cron' : '', expr: schedule, display: schedule }, schedule_display: schedule } as CronJob
    return scheduleText(job ?? said, t, i18n.language as Lang)
  }
}

function JobCard({ job: made }: { job: MadeJob }) {
  const { t } = useT()
  const nav = useNav()
  const { profile } = useChatContext()
  const { enabled, byId, ofJob } = useProjects()
  const schedule = useSchedule()
  const isIt = (j: CronJob): boolean => j.id === made.id && (j.profile || 'default') === profile
  const job = useListed<CronJob[]>('jobs', () => window.nisso.cronJobs('all'), (l) => l.some(isIt))?.find(isIt)
  const project = enabled ? byId(ofJob(profile, made.id)) : null
  const when = schedule(made, job)
  const open = (): void => {
    writeCronJob({ profile, id: made.id })
    nav.navigate('cron')
  }
  return <Card icon={Calendar} name={job?.name || made.name || made.id} about={project ? t('projects.result.jobIn', { when, ...inProject(project) }) : when} onOpen={job && open} />
}

// In a lent bot's conversation nothing of this machine is asked for, as it is all on its host's.

function StrangersDoc({ path }: { path: string }) {
  const { t } = useT()
  return <Card icon={FileText} name={basename(path)} about={t('projects.result.doc')} />
}

function StrangersJob({ job }: { job: MadeJob }) {
  return <Card icon={Calendar} name={job.name || job.id} about={useSchedule()(job)} />
}
