// The Documents page's top on the phone: search, favorites and places in one row, and the way back up.
import { Search, Star } from 'lucide-react'
import type { Place } from '../../shared/files'
import { useT } from '../i18n/I18nProvider'

interface Fav {
  path: string
  isDoc: boolean
  title: string
  icon: string
}

export function DocsPhoneBar<F extends Fav>({ places, place, favorites, crumbs, query, onQuery, onPlace, onFolder, onFavorite }: {
  places: Place[]
  place: Place | null
  favorites: F[]
  /** From the place to the open folder. */
  crumbs: { label: string; path: string }[]
  query: string
  onQuery(q: string): void
  onPlace(p: Place): void
  onFolder(path: string): void
  onFavorite(f: F): void
}) {
  const { t } = useT()
  return (
    <>
      <label className="m-search">
        <Search size={18} strokeWidth={1.75} aria-hidden="true" />
        <input type="search" placeholder={t('docs.sidebar.searchPlaceholder')} aria-label={t('docs.sidebar.searchLabel')} value={query} onChange={(e) => onQuery(e.target.value)} />
      </label>
      <div className="m-chips" role="group" aria-label={t('docs.sidebar.places')}>
        {places.map((p) => (
          <button key={p.path} type="button" className="m-chip" aria-pressed={p.path === place?.path} onClick={() => onPlace(p)}>
            {p.label}
          </button>
        ))}
        {favorites.map((f) => (
          <button key={f.path} type="button" className="m-chip" onClick={() => onFavorite(f)}>
            <Star size={14} aria-hidden="true" /> {f.title}
          </button>
        ))}
      </div>
      {crumbs.length > 1 && (
        <nav className="m-crumbs" aria-label={t('docs.page.path')}>
          {crumbs.map((c, i) =>
            i < crumbs.length - 1 ? (
              <span key={c.path}>
                <button type="button" onClick={() => onFolder(c.path)}>
                  {c.label}
                </button>
                <span aria-hidden="true">›</span>
              </span>
            ) : (
              <b key={c.path} aria-current="page">
                {c.label}
              </b>
            )
          )}
        </nav>
      )}
    </>
  )
}
