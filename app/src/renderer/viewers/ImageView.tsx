import { useState } from 'react'
import { useT } from '../i18n/I18nProvider'

/** An image fitted to the pane; a click toggles 100% (natural size, scrollable). */
export function ImageView({ dataUrl, alt = '', onError }: { dataUrl: string; alt?: string; onError?: () => void }) {
  const { t } = useT()
  const [actual, setActual] = useState(false)
  return (
    <div className={actual ? 'image-view image-view-actual' : 'image-view'}>
      <img
        src={dataUrl}
        alt={alt}
        title={actual ? t('viewers.fit') : '100%'}
        onClick={() => setActual((a) => !a)}
        onError={onError}
        draggable={false}
      />
    </div>
  )
}
