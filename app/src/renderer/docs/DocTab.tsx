// A document in a tab of its own: the same editor as on the Documents page, without the folder tree.
import { useEffect, useState } from 'react'
import { isDocPath } from '../../shared/docs'
import type { Place } from '../../shared/files'
import { useNav } from '../shell/Nav'
import { usePaneHost } from '../shell/PaneHost'
import { FileViewer } from '../viewers/FileViewer'
import { DocEditor } from './DocEditor'
import { baseName } from './format'

/** `onMoved`: the document went elsewhere (on the phone, or by a bot); the tab follows it. */
export function DocTab({ path, onClose, onMoved }: { path: string; onClose(): void; onMoved?(path: string): void }) {
  const nav = useNav()
  const host = usePaneHost()
  const [places, setPlaces] = useState<Place[] | null>(null)
  const [favorite, setFavorite] = useState(false)

  useEffect(() => {
    let live = true
    window.nisso
      .docsPlaces()
      .then((p) => live && setPlaces(p))
      .catch(() => live && setPlaces([]))
    window.nisso
      .docsPrefs()
      .then((p) => live && setFavorite(p.favorites.includes(path)))
      .catch(() => undefined)
    return () => {
      live = false
    }
  }, [path])

  if (!places) return null
  const place = places.filter((p) => path.startsWith(`${p.path}/`)).sort((a, b) => b.path.length - a.path.length)[0]
  // A folder that is no longer shared with the app: the document can only be read.
  if (!place) return <FileViewer path={path} />
  return (
    <div className="dc-page dc-page-editor">
      <DocEditor
        key={path}
        path={path}
        place={place}
        favorite={favorite}
        onFavorite={(on) =>
          void window.nisso
            .docSetFavorite(path, on)
            .then((p) => setFavorite(p.favorites.includes(path)))
            .catch(() => undefined)
        }
        onCrumb={(folder) => nav.openFile(folder, { folder: true })}
        onClose={onClose}
        onMoved={onMoved}
        onOpenDoc={(p) => host.open({ kind: 'file', path: p, title: baseName(p), ...(isDocPath(p) ? { edit: true } : {}) })}
      />
    </div>
  )
}
