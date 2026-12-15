import type { Project } from '../../shared/projects'
import './projects.css'

/** The first character as it is seen: a flag or an emoji of several parts is one. */
function firstOf(name: string): string {
  const s = name.trim()
  if (typeof Intl.Segmenter !== 'function') return [...s][0] ?? ''
  for (const { segment } of new Intl.Segmenter().segment(s)) return segment
  return ''
}

/** A project's sign: its colour with the first letter of its name. Only an ornament beside the name. */
export function ProjectMark({ project, size = 18 }: { project: Pick<Project, 'name' | 'color'>; size?: number }) {
  const radius = size < 18 ? 'var(--r-sm)' : size < 28 ? 'var(--r-md)' : 'var(--r-lg)'
  return (
    <span className="pj-mark" aria-hidden="true" style={{ width: size, height: size, borderRadius: radius, background: project.color, fontSize: Math.round(size * 0.5) }}>
      {firstOf(project.name).toUpperCase()}
    </span>
  )
}
