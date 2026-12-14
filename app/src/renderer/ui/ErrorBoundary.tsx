import { Component, Fragment, type ReactNode } from 'react'
import { useT } from '../i18n/I18nProvider'

interface State {
  failed: boolean
  /** Bumped by Reload: the children mount again from scratch. */
  generation: number
}

function Fallback({ onReload }: { onReload: () => void }) {
  const { t } = useT()
  return (
    <div className="render-error">
      <p className="muted">{t('ui.errorBoundary.failed')}</p>
      <button type="button" className="btn" onClick={onReload}>
        {t('ui.errorBoundary.reload')}
      </button>
    </div>
  )
}

/** Catches a render crash of its subtree; the fallback offers a remount. */
interface Props {
  children: ReactNode
  /** When it changes while the fallback is shown, the children mount again (e.g. another session). */
  resetKey?: unknown
}

export class ErrorBoundary extends Component<Props, State> {
  state: State = { failed: false, generation: 0 }

  static getDerivedStateFromError(): Partial<State> {
    return { failed: true }
  }

  componentDidCatch(error: unknown): void {
    console.error('[ui] render failed', error)
  }

  componentDidUpdate(prev: Props): void {
    if (this.state.failed && prev.resetKey !== this.props.resetKey) this.reload()
  }

  private reload = (): void => {
    this.setState((s) => ({ failed: false, generation: s.generation + 1 }))
  }

  render(): ReactNode {
    if (this.state.failed) {
      return <Fallback onReload={this.reload} />
    }
    return <Fragment key={this.state.generation}>{this.props.children}</Fragment>
  }
}
