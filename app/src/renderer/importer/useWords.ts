import type { Lang } from '../../shared/i18n'
import { formatNumber } from '../../shared/i18n/format'
import { useT } from '../i18n/I18nProvider'
import type { T } from './words'

/** The translator, and a number as its options: `count` picks the plural form, `n` is how it is shown. */
export function useWords() {
  const { t, i18n } = useT()
  const num = (n: number) => formatNumber(n, i18n.language as Lang)
  return { t: t as unknown as T, num, many: (count: number) => ({ count, n: num(count) }) }
}
