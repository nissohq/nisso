// The English demo data behind the README pictures: an invented coffee roastery. Every name and number is made up.
// It has the same exports as the mock server's own fixtures; mock-demo.mjs loads it in their place.
import * as base from '../mock-engine/fixtures.mjs'

const H = 3600
const now = () => Math.floor(Date.now() / 1000)
/** Unix seconds of a clock time today (or `days` from today). */
const at = (hour, days = 0) => {
  const d = new Date()
  d.setHours(hour, 0, 0, 0)
  d.setDate(d.getDate() + days)
  return Math.floor(d.getTime() / 1000)
}
/** The last and the next time a weekday (0 = Sunday) had that hour. */
const weekday = (day, hour) => {
  const back = (new Date().getDay() - day + 7) % 7 || 7
  return [at(hour, -back), at(hour, 7 - back)]
}
const iso = (s) => new Date(s * 1000).toISOString()
/** The server's two board ids, whatever the fixtures call them (the names below are what the app shows). */
const [BOARD_A, BOARD_B] = Object.keys(base.makeBoards())

export const COLUMN_ORDER = base.COLUMN_ORDER

const BOTS = [
  ['default', 'Nisso', 'Main assistant', 'claude-opus-5-5'],
  ['mira', 'Mira', 'Content and SEO', 'claude-sonnet-5-5'],
  ['neo', 'Neo', 'Web developer', 'claude-opus-5-5'],
  ['abacus', 'Abacus', 'Bookkeeping', 'claude-sonnet-5-5'],
  ['scout', 'Scout', 'Market research', 'claude-haiku-4-5']
]

export function makeProfiles() {
  return BOTS.map(([name, display_name, title, model]) => ({
    name, path: `/Users/mock/profiles/${name}`, is_default: name === 'default', model, provider: 'anthropic', skill_count: 12 + name.length,
    gateway_running: name !== 'scout', description: title, display_name, bot_title: title, ui_meta: {}
  }))
}

export function makeBoards() {
  const t = now()
  const task = (id, title, assignee, status, summary, o = {}) => ({
    id, title, body: o.body ?? title, assignee, status, priority: o.priority ?? 0, created_by: 'default', created_at: t - 20 * H,
    started_at: status === 'running' ? t - 25 * 60 : null, completed_at: status === 'done' ? t - 3 * H : null,
    workspace_kind: 'scratch', workspace_path: null, tenant: null, branch_name: null, project_id: null, result: status === 'done' ? summary : null,
    consecutive_failures: 0, last_failure_error: null, last_heartbeat_at: status === 'running' ? t - 40 : null,
    current_run_id: status === 'running' ? 900 + id.length : null, skills: [], session_id: null, block_kind: status === 'blocked' ? 'human' : null,
    latest_summary: summary, comment_count: 0, link_counts: { parents: 0, children: 0 }, progress: null
  })
  return {
    [BOARD_A]: {
      meta: { slug: BOARD_A, name: 'Website', description: 'Shop and content', icon: '☕', color: '#6d5efc' },
      tasks: [
        task('t_news', 'December newsletter: approve before sending', 'mira', 'review', 'The draft is ready: holiday opening hours, the new Ethiopian roast, and the gift box offer.', { priority: 2 }),
        task('t_shop', 'Gift box page: ready for review', 'neo', 'review', 'The page works on desktop and phone. Checkout was tested with a test card.'),
        task('t_links', 'Fix broken links in the blog', 'neo', 'running', '14 of 22 links are fixed.'),
        task('t_price', 'Compare prices with four other roasters', 'scout', 'running', 'Two of the four shops are done.'),
        task('t_brew', 'Brewing guide: cold brew', 'mira', 'todo', null),
        task('t_alt', 'Alt texts for the product photos', 'mira', 'done', 'All 36 photos have an alt text.')
      ]
    },
    [BOARD_B]: {
      meta: { slug: BOARD_B, name: 'Office', description: 'Orders and invoices', icon: '📦', color: '#16a34a' },
      tasks: [
        task('t_beans', 'Green bean order: which supplier?', 'abacus', 'blocked', 'Two offers are in. The first is 4% cheaper, the second delivers a week earlier.'),
        task('t_inv', 'Invoices for November', 'abacus', 'running', '9 of 14 invoices are written.'),
        task('t_whole', 'Offer for the wholesale customer', 'default', 'done', 'The offer was sent as a PDF.')
      ]
    }
  }
}

const call = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } })

export function makeSessions() {
  const t = now()
  const row = (id, source, title, preview, profile, ago, count, tools = 0) => ({
    id, source, title, preview, model: 'claude-opus-5-5', started_at: t - ago - 600, ended_at: t - ago, last_active: t - ago, message_count: count,
    tool_call_count: tools, cwd: '/Users/mock/Documents', parent_session_id: null, _lineage_root_id: id, is_active: false, profile, archived: false, pinned: false
  })
  const sessions = [
    row('20261201_090000_aa0001', 'gui', 'Weekly sales summary', 'Sales were up 8% on the week before.', 'default', 10 * 60, 6, 2),
    row('20261201_080000_aa0002', 'gui', 'Gift box page', 'The page is live on the test address.', 'neo', 2 * H, 2),
    row('20261130_160000_aa0003', 'telegram', 'Newsletter subject lines', 'I would take the second one.', 'mira', 17 * H, 2),
    row('20261130_110000_aa0004', 'gui', 'Which grinder for the shop?', 'Three grinders fit the budget.', 'scout', 22 * H, 2),
    row('20261129_140000_aa0005', 'gui', 'November invoices', 'Five invoices are still open.', 'abacus', 2 * 24 * H, 2),
    row('20261128_140000_aa0006', 'gui', 'Holiday opening hours', 'I added them to the website and the newsletter.', 'default', 3 * 24 * H, 2),
    row('20261201_070000_bb0001', 'kanban', 'Fix broken links in the blog', 'Run: link check', 'neo', 25 * 60, 2),
    row('20261201_060000_bb0002', 'cron', 'Morning summary', 'Two approvals are waiting.', 'default', 3 * H, 2)
  ]
  const messages = Object.fromEntries(sessions.map((s) => [s.id, []]))
  const add = (sid, role, ago, o) =>
    messages[sid].push({
      id: messages[sid].length + 1, session_id: sid, role, content: null, tool_call_id: null, tool_calls: null, tool_name: null, timestamp: t - ago,
      finish_reason: role === 'assistant' && !o.tool_calls ? 'stop' : null, reasoning: null, display_kind: 'normal', display_content: null, display_metadata: null,
      message_uid: `${sid}-${messages[sid].length + 1}`, ...o
    })
  const s = sessions[0].id
  add(s, 'user', 760, { content: 'How did the shop do last week? Compare it with the week before.' })
  add(s, 'assistant', 755, { reasoning: 'I need both weekly exports, then a short comparison.', tool_calls: [call('c1', 'read_file', { path: '~/Documents/sales/week-48.csv' }), call('c2', 'read_file', { path: '~/Documents/sales/week-47.csv' })] })
  add(s, 'tool', 750, { tool_call_id: 'c1', tool_name: 'read_file', content: JSON.stringify({ text: 'orders,revenue\n214,6420', truncated: false }) })
  add(s, 'tool', 748, { tool_call_id: 'c2', tool_name: 'read_file', content: JSON.stringify({ text: 'orders,revenue\n198,5940', truncated: false }) })
  add(s, 'assistant', 740, {
    content: [
      'A good week: **revenue was up 8%**, and most of it came from the gift boxes.',
      '',
      '| | Week 47 | Week 48 | Change |',
      '| --- | --- | --- | --- |',
      '| Orders | 198 | 214 | +8% |',
      '| Revenue | €5,940 | €6,420 | +8% |',
      '| Gift boxes | 21 | 46 | +119% |'
    ].join('\n')
  })
  add(s, 'user', 640, { content: 'Nice. What should we do this week?' })
  add(s, 'assistant', 600, {
    content: [
      'Three things, in this order:',
      '',
      '1. **Restock the gift boxes.** At this pace they run out on Thursday.',
      '2. **Send the December newsletter.** Mira has finished the draft; it is waiting for your approval.',
      '3. **Choose a bean supplier.** Abacus has two offers and a question for you.',
      '',
      'Shall I write the order for 60 more boxes?'
    ].join('\n')
  })
  for (const x of sessions.slice(1)) {
    add(x.id, 'user', t - x.last_active + 30, { content: x.title })
    add(x.id, 'assistant', t - x.last_active, { content: x.preview })
  }
  return { sessions, messages }
}

export function makeCron() {
  const job = (id, name, prompt, expr, display, profile, [last, next], paused = false) => ({
    id, name, prompt, schedule: { kind: 'cron', expr, display }, schedule_display: display, enabled: !paused, state: paused ? 'paused' : 'scheduled',
    next_run_at: paused ? null : iso(next), last_run_at: iso(last), last_error: null,
    latest_execution: { id: `ex_${id}`, status: 'success', claimed_at: iso(last), error: null }, live_execution: null,
    profile, profile_name: BOTS.find((b) => b[0] === profile)[1], is_default_profile: profile === 'default'
  })
  const monday = weekday(1, 9)
  const friday = weekday(5, 14)
  const jobs = [
    job('j_morning', 'Morning summary', 'Summarise what is due today and what is waiting for my approval.', '0 8 * * *', 'every day 8:00', 'default', [at(8), at(8, 1)]),
    job('j_sales', 'Weekly sales report', 'Compare last week with the week before and write a short report.', '0 9 * * 1', 'Mondays 9:00', 'abacus', monday),
    job('j_links', 'Check the website for broken links', 'Check every page and open a task for each broken link.', '0 3 * * *', 'every day 3:00', 'neo', [at(3), at(3, 1)]),
    job('j_prices', 'Watch the competitors’ prices', 'Check four shops and tell me only when a price changed.', '0 7 * * *', 'every day 7:00', 'scout', [at(7), at(7, 1)]),
    job('j_social', 'Post ideas for the week', 'Suggest three posts based on what sold well.', '0 14 * * 5', 'Fridays 14:00', 'mira', friday, true)
  ]
  const run = (id, jobId, title, preview, end, profile) => ({
    id, source: 'cron', title, preview, started_at: end - 120, ended_at: end, last_active: end, message_count: 2, cron_job_id: jobId,
    cron_execution_id: `ex_${id}`, is_active: false, scheduler_owned: true, profile
  })
  return {
    jobs,
    runs: {
      j_morning: [run('20261201_060000_bb0002', 'j_morning', 'Morning summary', 'Two approvals are waiting.', at(8), 'default')],
      j_sales: [run('20261129_090000_cc0001', 'j_sales', 'Weekly sales report', 'Revenue was up 8%.', monday[0], 'abacus')],
      j_links: [run('20261201_030000_cc0002', 'j_links', 'Check the website for broken links', 'No new broken links.', at(3), 'neo')],
      j_prices: [run('20261130_070000_cc0003', 'j_prices', 'Watch the competitors’ prices', 'No price changed.', at(7), 'scout')],
      j_social: []
    }
  }
}

export function makeAdmin() {
  const admin = base.makeAdmin()
  const skill = (name, description, category, provenance, usage) => ({
    name, description, category, enabled: true, locked: false, usage, provenance, content: `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${description}\n`
  })
  admin.skills.splice(0, admin.skills.length,
    skill('tone-of-voice', 'How the roastery writes to its customers', 'Writing', 'agent', 41),
    skill('invoice-check', 'Checks an invoice before it is sent', 'Finance', 'agent', 18),
    skill('web-research', 'Web research with sources', 'Research', 'bundled', 12))
  admin.memories.splice(0, admin.memories.length,
    { source: 'memory', body: 'The weekly report goes out on Monday morning.' },
    { source: 'profile', body: 'Alex likes short answers that start with the result.' })
  return admin
}

export const applySettingsDemo = () => {}
/** Only `--projects-into` uses them; the pictures have no projects. */
export const makeProjects = () => ({})

/** Rows of the demo memory database: [days ago, tier, keywords, text]. */
export const MEMORIES = [
  [0, 'hot', 'gift box, stock', 'The gift boxes run out on Thursday at the current pace; 60 more are needed.'],
  [0, 'hot', 'newsletter, gift box, december', 'The December newsletter leads with the gift box and the holiday opening hours.'],
  [1, 'hot', 'supplier, beans, price', 'Two suppliers sent an offer for green beans; the first is 4% cheaper, the second is a week faster.'],
  [1, 'warm', 'website, gift box, checkout', 'The gift box page has its own checkout and was tested with a test card.'],
  [2, 'warm', 'invoice, wholesale', 'Wholesale customers pay within 14 days; invoices go out on the last working day.'],
  [3, 'warm', 'newsletter, tone', 'Newsletters are short and friendly, with one offer only.'],
  [3, 'warm', 'opening hours, december, website', 'The shop is closed on 25 and 26 December.'],
  [4, 'warm', 'beans, ethiopia, roast', 'The new Ethiopian roast is light, with notes of peach and jasmine.'],
  [5, 'shared', 'alex, tone', 'Alex likes short answers that start with the result.'],
  [6, 'warm', 'competitors, price', 'Four other roasters are watched twice a week; report only a changed price.'],
  [7, 'warm', 'website, blog, brewing', 'Brewing guides are the most read pages of the blog.'],
  [8, 'warm', 'wholesale, offer, price', 'The wholesale offer starts at 10 kg a month with a 12% discount.'],
  [9, 'shared', 'report, sales', 'The weekly sales report compares orders, revenue and gift boxes with the week before.'],
  [11, 'warm', 'grinder, shop', 'The shop needs a quieter grinder; the budget is 900 euros.'],
  [12, 'cold', 'supplier, beans, delivery', 'In October a bean delivery was five days late.'],
  [14, 'warm', 'newsletter, blog, brewing', 'The newsletter links to one brewing guide every month.'],
  [16, 'warm', 'website, checkout, price', 'Shipping is free above 45 euros.'],
  [18, 'cold', 'roast, stock, beans', 'The espresso blend sells twice as fast as the filter roasts.'],
  [21, 'cold', 'sales, report, wholesale', 'A third of the November revenue came from wholesale.'],
  [24, 'cold', 'shop, opening hours', 'On Saturdays the shop opens at nine.']
]

/** Small static pages for the published apps: [slug, title, bot, versions, html]. */
const page = (title, body) =>
  `<!doctype html><html lang="en"><meta charset="utf-8"><title>${title}</title><style>body{margin:0;font:16px system-ui;background:#f7f3ee;color:#2b211a;padding:40px}h1{margin:0 0 24px;font-size:30px}.g{display:grid;grid-template-columns:repeat(3,1fr);gap:16px}.c{background:#fff;border-radius:14px;padding:20px}.n{font-size:34px;font-weight:700}</style><h1>${title}</h1><div class="g">${body}</div>`
const card = (label, value) => `<div class="c"><div>${label}</div><div class="n">${value}</div></div>`
export const APPS = [
  ['sales-dashboard', 'Sales dashboard', 'abacus', 4, page('Sales dashboard', card('Orders', '214') + card('Revenue', '€6,420') + card('Gift boxes', '46'))],
  ['roast-calendar', 'Roast calendar', 'default', 2, page('Roast calendar', card('Monday', 'Espresso') + card('Wednesday', 'Ethiopia') + card('Friday', 'Decaf'))],
  ['brew-ratio', 'Brew ratio calculator', 'neo', 3, page('Brew ratio', card('Coffee', '18 g') + card('Water', '300 g') + card('Ratio', '1 : 16.7'))]
]
