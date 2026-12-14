import { createContext, useContext, type ReactElement, type ReactNode } from 'react'
import ReactMarkdown, { defaultUrlTransform, type Components, type UrlTransform } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { limitTree, tooMuchToParse } from './heavy'

/**
 * How markdown links open. Without a provider (home page, inbox) they go to the external browser
 * through main; the chat and the markdown file viewer provide one that opens files and urls in the pane.
 */
export interface LinkHandler {
  onLink(href: string, ev: { metaKey: boolean }): void
  /** Turn inline code that is a path (`linkable`) into a link too (chat text). */
  linkable?: (text: string) => boolean
  /** A tooltip when the link cannot be followed here (the phone: local files and pages): it renders disabled. */
  disabled?: (href: string) => string | null
}

export const LinkHandlerContext = createContext<LinkHandler | null>(null)

function Link({ href, children }: { href?: string; children?: ReactNode }) {
  const handler = useContext(LinkHandlerContext)
  const off = href ? handler?.disabled?.(href) ?? null : null
  return (
    <a
      href={href}
      title={off ?? undefined}
      aria-disabled={off ? true : undefined}
      className={off ? 'md-disabled' : undefined}
      onClick={(e) => {
        e.preventDefault()
        if (!href || off) return
        if (handler) handler.onLink(href, { metaKey: e.metaKey })
        else void window.nisso.openExternal(href).catch(() => {})
      }}
    >
      {children}
    </a>
  )
}

function InlineCode({ className, children }: { className?: string; children?: ReactNode }) {
  const handler = useContext(LinkHandlerContext)
  const text = typeof children === 'string' ? children : null
  // A fenced block's text ends with a newline (or carries a language class): only inline spans qualify.
  if (handler?.linkable && text && !className && !text.includes('\n') && handler.linkable(text)) {
    const off = handler.disabled?.(text) ?? null
    return (
      <a
        href={text}
        className={off ? 'md-path md-disabled' : 'md-path'}
        title={off ?? undefined}
        aria-disabled={off ? true : undefined}
        onClick={(e) => {
          e.preventDefault()
          if (off) return
          handler.onLink(text, { metaKey: e.metaKey })
        }}
      >
        <code>{text}</code>
      </a>
    )
  }
  return <code className={className}>{children}</code>
}

/**
 * react-markdown's default blanks every scheme but http(s)/mailto/irc/xmpp, which kills `file://` links.
 * Kept: `file:`, `data:image/…` image sources (the file viewer shows them) and whatever the default keeps
 * (relative and absolute paths, http(s), mailto). Blanked: `javascript:`, `vbscript:`, other `data:` and the rest.
 */
export const urlTransform: UrlTransform = (url, key) => {
  const u = url.trim()
  if (/^file:/i.test(u)) return u
  if (key === 'src' && /^data:image\//i.test(u)) return u
  return defaultUrlTransform(u)
}

/** Where a stranger's link leads, if it may be opened at all: http and https only. */
export function strangerUrl(href: string | undefined): URL | null {
  if (!href || href.length > 2000) return null
  try {
    const u = new URL(href)
    return u.protocol === 'http:' || u.protocol === 'https:' ? u : null
  } catch {
    return null
  }
}

/** Asks before a stranger's link opens. Without one, such a link does nothing. */
export const StrangerLinkContext = createContext<((url: URL) => void) | null>(null)

/** A button, not an anchor: no key and no mouse button opens it by itself. */
function StrangerLink({ href, children }: { href?: string; children?: ReactNode }) {
  const ask = useContext(StrangerLinkContext)
  const url = strangerUrl(href)
  if (!url || !ask) return <span>{children}</span>
  return (
    <button type="button" className="md-link" title={url.href} onClick={() => ask(url)}>
      {children}
    </button>
  )
}

/** A stranger's text: nothing in it is loaded, and nothing opens unasked. */
const strangerComponents: Components = {
  a: ({ href, children }) => <StrangerLink href={href}>{children}</StrangerLink>,
  code: ({ className, children }) => <code className={className}>{children}</code>,
  img: ({ alt }) => <span className="md-img-alt">{alt}</span>
}
const strangerTransform: UrlTransform = (url) => (strangerUrl(url.trim()) ? url.trim() : '')

const plugins = [remarkGfm]

// No raw HTML (without rehype-raw react-markdown prints it as text). Links open through main.
const components: Components = {
  a: ({ href, children }) => <Link href={href}>{children}</Link>,
  code: ({ className, children }) => <InlineCode className={className}>{children}</InlineCode>,
  img: ({ alt }) => <span className="md-img-alt">{alt}</span>
}

/** `components` overrides the defaults per element (the file viewer resolves local images). */
export function Markdown({ children, components: own, className }: { children: string; components?: Components; className?: string }) {
  return (
    <div className={className ? `md ${className}` : 'md'}>
      <ReactMarkdown remarkPlugins={plugins} urlTransform={urlTransform} components={own ? { ...components, ...own } : components}>
        {children}
      </ReactMarkdown>
    </div>
  )
}

/** A text of someone else's bot, parsed here and now, and how much it is; null when it is too much, or cannot be drawn. */
export function drawStranger(text: string): { element: ReactElement; cost: number } | null {
  if (tooMuchToParse(text)) return null
  let cost = 0
  try {
    // It is a plain function: called so, it can be timed, and what it throws is caught.
    const inside = ReactMarkdown({ children: text, remarkPlugins: [remarkGfm, [limitTree, (n: number) => (cost = n)]], urlTransform: strangerTransform, components: strangerComponents })
    return { element: <div className="md">{inside}</div>, cost }
  } catch {
    return null
  }
}
