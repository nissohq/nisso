// Realistic invented fixtures for the mock engine server. Fresh deep state per call: the server mutates it.

const H = 3600
const nowS = () => Math.floor(Date.now() / 1000)

export const BOTS = [
  { name: 'nim', display: 'Nim', title: 'Developer', model: 'claude-opus-5-5' },
  { name: 'mira', display: 'Mira', title: 'Content and SEO', model: 'claude-sonnet-5-5' },
  { name: 'vesper', display: 'Vesper', title: 'Reviewer', model: 'claude-opus-5-5' },
  { name: 'rowan', display: 'Rowan', title: 'Market researcher', model: 'claude-sonnet-5-5' },
  { name: 'sage', display: 'Sage', title: 'Source finder', model: 'claude-haiku-4-5' },
  { name: 'abby', display: 'Abby', title: 'Invoicing and finance', model: 'claude-sonnet-5-5' },
  { name: 'basil', display: 'Basil', title: 'Copywriter', model: 'claude-sonnet-5-5' }
]

/**
 * Gateway asleep (round 24 Bots mock pages): Basil and Sage sleep, Nim is the half-set-up bot (no channel, no
 * routine, never ran). Hidden bots (Nim, Rowan, Sage on the mock pages) are app prefs: set them in the dev slot.
 */
const ASLEEP = new Set(['basil', 'nim', 'sage'])

export function makeProfiles() {
  const mk = (name, display, title, model, isDefault = false) => ({
    name,
    path: `/Users/mock/.hermes/profiles/${name}`,
    is_default: isDefault,
    model,
    provider: 'anthropic',
    skill_count: 12 + name.length,
    gateway_running: !ASLEEP.has(name),
    description: title,
    display_name: display,
    bot_title: title,
    ui_meta: {}
  })
  return [
    mk('default', 'Nisso', 'Main assistant', 'claude-opus-5-5', true),
    ...BOTS.map((b) => mk(b.name, b.display, b.title, b.model))
  ]
}

const STATUSES = ['triage', 'todo', 'scheduled', 'ready', 'running', 'blocked', 'review', 'done']
export const COLUMN_ORDER = STATUSES

export function makeBoards() {
  const t = nowS()
  const task = (id, title, assignee, status, extra = {}) => ({
    id,
    title,
    body: extra.body ?? `${title}\n\nDetails are in the task description.`,
    assignee,
    status,
    priority: 0,
    created_by: 'default',
    created_at: t - 20 * H,
    started_at: status === 'running' ? t - 25 * 60 : null,
    completed_at: status === 'done' ? t - 3 * H : null,
    workspace_kind: 'scratch',
    workspace_path: null,
    tenant: null,
    branch_name: null,
    project_id: null,
    result: extra.result ?? null,
    consecutive_failures: 0,
    last_failure_error: null,
    last_heartbeat_at: status === 'running' ? t - 40 : null,
    current_run_id: status === 'running' ? 900 + id.length : null,
    skills: [],
    session_id: null,
    block_kind: status === 'blocked' ? 'human' : null,
    latest_summary: extra.summary ?? null,
    comment_count: extra.comments ?? 0,
    link_counts: { parents: 0, children: 0 },
    progress: null,
    ...extra.fields
  })
  return {
    product: {
      meta: { slug: 'product', name: 'Product', description: 'Product development and content', icon: '🛠', color: '#6d5efc' },
      tasks: [
        task('t_hk49', 'Northwind W49: preview of 2 articles', 'mira', 'review', {
          summary: 'The drafts of two articles are ready, with the meta descriptions and the internal links built in.',
          comments: 1,
          fields: { session_id: '20261124_090112_a1b2c3', priority: 2 }
        }),
        task('t_mx48', 'Acme W48: Nim builds in two articles', 'nim', 'todo', { summary: 'The first article is in, working on the second.', fields: { session_id: '20261124_090112_a1b2c3' } }),
        task('t_sch1', 'Collect the Search Console errors', 'vesper', 'running', {
          summary: 'The list of the 404 pages is done, working on the coverage errors.'
        }),
        task('t_nl1', 'Approve the weekly newsletter', 'default', 'review', {
          summary: 'The newsletter draft is ready, sending it waits for approval.'
        }),
        task('t_bl2', 'Fix the mobile view of the blog template', 'nim', 'todo', { fields: { session_id: '20261124_090112_a1b2c3' } }),
        task('t_cmp1', 'Update competitor prices (12 products)', 'rowan', 'running'),
        task('t_don1', 'Put together the weekly report W47', 'abby', 'done', {
          result: 'Report is ready.',
          summary: 'The W47 report is in the folder as a PDF.',
          fields: { session_id: '20261124_090112_a1b2c3' }
        })
      ]
    },
    clients: {
      meta: { slug: 'clients', name: 'Clients', description: 'Client tasks', icon: '👥', color: '#16a34a' },
      tasks: [
        task('t_mon1', 'Banner for the spring fair', 'vesper', 'review', {
          summary: 'Three versions are in the folder, I recommend version A.',
          comments: 2
        }),
        task('t_szla', 'Issue the November invoices', 'abby', 'running', { summary: '4 of 7 invoices are ready.' }),
        task('t_fb1', 'Access to the Meta ad account', 'default', 'blocked', {
          summary: 'No permission for the Meta Business account.'
        }),
        task('t_off1', 'Quote: website maintenance', 'sage', 'todo'),
        task('t_ok1', 'Client onboarding email template', 'basil', 'done', { result: 'Sent.', summary: 'The template is approved.' })
      ]
    }
  }
}

function msg(id, sid, role, ts, extra = {}) {
  return {
    id,
    session_id: sid,
    role,
    content: extra.content ?? null,
    tool_call_id: extra.tool_call_id ?? null,
    tool_calls: extra.tool_calls ?? null,
    tool_name: extra.tool_name ?? null,
    timestamp: ts,
    finish_reason: extra.finish_reason ?? null,
    reasoning: extra.reasoning ?? null,
    display_kind: extra.display_kind ?? 'normal',
    display_content: extra.display_content ?? null,
    display_metadata: null,
    message_uid: `${sid}-${id}`
  }
}

const call = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } })

export function makeSessions() {
  const t = nowS()
  const row = (id, source, title, preview, profile, ago, count, extra = {}) => ({
    id,
    source,
    title,
    preview,
    model: 'claude-opus-5-5',
    started_at: t - ago - 600,
    ended_at: extra.active ? null : t - ago,
    last_active: t - ago,
    message_count: count,
    tool_call_count: extra.tools ?? 0,
    cwd: '/Users/mock/projects',
    parent_session_id: null,
    _lineage_root_id: id,
    is_active: !!extra.active,
    profile,
    archived: false,
    pinned: false
  })
  const sessions = [
    row('20261124_090112_a1b2c3', 'gui', 'Summary of the weekly report', 'I am summing up the W47 report…', 'default', 600, 6, { tools: 1 }),
    row('20261123_164501_d4e5f6', 'telegram', 'Banner for the spring fair', 'The versions of the graphic are in the folder.', 'default', 18 * H, 4),
    row('20261123_101010_778899', 'cli', 'Look into the schema markup error', 'The JSON-LD is missing from the product page.', 'default', 26 * H, 8, { tools: 2 }),
    row('20261122_142233_aabbcc', 'gui', 'Black Friday ad ideas', 'Three directions: urgency, value, gift.', 'default', 2 * 24 * H, 4),
    row('20261121_083000_ddeeff', 'gui', 'Nim: blog template', 'The mobile view was broken by the flex wrap.', 'nim', 3 * 24 * H, 4, { tools: 1 }),
    row('20261124_070000_k1k2k3', 'kanban', 'Acme W48: Nim builds in two articles', 'Run: build in the article', 'nim', 25 * 60, 3),
    row('20261124_060000_c1c2c3', 'cron', 'Morning summary', 'Today: 3 approvals are waiting.', 'default', 3 * H, 2),
    // Bot sessions (Bots page): interactive chats plus automatic runs.
    row('20261120_101500_n0n0n1', 'gui', 'Nim: article template', 'The article template is ready, the images are still missing.', 'nim', 5 * 24 * H, 2),
    row('20261123_091500_m1m1m1', 'gui', 'Mira: keyword suggestions', 'I suggest five keywords for the blog post.', 'mira', 20 * H, 2),
    row('20261122_111500_m2m2m2', 'gui', 'Mira: meta descriptions', 'I rewrote the meta descriptions to 155 characters.', 'mira', 2 * 24 * H, 2),
    row('20261124_050000_k4k4k4', 'kanban', 'Acme W48: article images', 'Run: optimise images', 'nim', 4 * H, 2),
    row('20261123_220000_k5k5k5', 'kanban', 'Fix the mobile view of the blog template', 'Run: fix the mobile layout', 'nim', 12 * H, 2),
    row('20261124_040000_c4c4c4', 'cron', 'Nightly link check', 'No broken links.', 'nim', 5 * H, 2),
    row('20261123_030000_s1s1s1', 'subagent', 'Subtask: compress images', 'Three images compressed.', 'nim', 21 * H, 2),
    row('20261124_064500_k6k6k6', 'kanban', 'Acme W48: preview of two articles', 'Run: check the preview', 'mira', 2 * H, 2),
    row('20261124_020000_c5c5c5', 'cron', 'Weekly SEO report', 'The W47 SEO report is ready.', 'mira', 7 * H, 2),
    row('20261122_200000_k7k7k7', 'kanban', 'Keyword audit', 'Run: keyword audit', 'mira', 40 * H, 2),
    // Archived: only lists that ask for archived ones show it.
    { ...row('20261101_101500_ar1ar1', 'gui', 'Old blog ideas', 'Ten ideas for the first month.', 'nim', 23 * 24 * H, 2), archived: true }
  ]
  const messages = {
    [sessions[0].id]: [
      msg(1, sessions[0].id, 'user', t - 700, { content: 'Sum up the W47 weekly report!' }),
      msg(2, sessions[0].id, 'assistant', t - 690, {
        reasoning: 'I have to open the report file, then I give a short summary.',
        tool_calls: [call('call_1', 'read_file', { path: '~/Documents/Nisso/report-w47.md' })]
      }),
      msg(3, sessions[0].id, 'tool', t - 685, {
        tool_call_id: 'call_1',
        tool_name: 'read_file',
        content: JSON.stringify({ text: '# W47 report\nVisitors: 4,210 (+8%)\nConversion: 2.1%', truncated: false })
      }),
      msg(4, sessions[0].id, 'assistant', t - 680, {
        content:
          'The W47 report in short:\n\n- **Visitors:** 4,210 (+8% on the week before)\n- **Conversion:** 2.1%\n- The strongest source is organic search.',
        finish_reason: 'stop'
      }),
      msg(5, sessions[0].id, 'user', t - 620, { content: 'What do you suggest for next week?' }),
      msg(6, sessions[0].id, 'assistant', t - 600, {
        content: [
          'Two articles are worth updating, and the schema markup of the product pages needs a fix too.',
          '',
          'I wrote the plan here: [weekly-plan.md](/Users/mock/Documents/Nisso/weekly-plan.md), the preview runs at http://localhost:5173/. The draft of the schema: `~/projects/acme/product-sema.json`.',
          '',
          'The new summary card:',
          '',
          '```html',
          '<!doctype html>',
          '<html lang="en">',
          '<head>',
          '  <meta charset="utf-8">',
          '  <style>',
          '    body { font: 14px system-ui, sans-serif; margin: 24px; color: #1d1d1f; }',
          '    .card { max-width: 320px; padding: 16px; border: 1px solid #e5e5ea; border-radius: 8px; }',
          '    .card h2 { margin: 0 0 8px; font-size: 16px; }',
          '    .num { font-size: 28px; font-weight: 600; }',
          '  </style>',
          '</head>',
          '<body>',
          '  <div class="card">',
          '    <h2>W47 visitors</h2>',
          '    <div class="num">4,210</div>',
          '    <p>+8% on the week before</p>',
          '  </div>',
          '</body>',
          '</html>',
          '```'
        ].join('\n'),
        finish_reason: 'stop'
      })
    ],
    [sessions[1].id]: [
      msg(1, sessions[1].id, 'user', t - 18 * H - 30, { content: 'Where are the banners for the spring fair?' }),
      msg(2, sessions[1].id, 'assistant', t - 18 * H - 20, { content: 'Attached to the kanban task: three versions.', finish_reason: 'stop' }),
      msg(3, sessions[1].id, 'user', t - 18 * H - 10, { content: 'Thanks, A will do.' }),
      msg(4, sessions[1].id, 'assistant', t - 18 * H, { content: 'OK, I will note it on the task.', finish_reason: 'stop' })
    ],
    [sessions[2].id]: [
      msg(1, sessions[2].id, 'user', t - 26 * H - 100, { content: 'Why does the product schema not show in the Google test?' }),
      msg(2, sessions[2].id, 'assistant', t - 26 * H - 90, {
        tool_calls: [call('call_a', 'web_fetch', { url: 'https://shop.example/product/x' })]
      }),
      msg(3, sessions[2].id, 'tool', t - 26 * H - 85, {
        tool_call_id: 'call_a',
        tool_name: 'web_fetch',
        content: JSON.stringify({ status: 200, bytes: 48211, note: 'no application/ld+json block' })
      }),
      msg(4, sessions[2].id, 'assistant', t - 26 * H - 80, {
        tool_calls: [call('call_b', 'grep', { pattern: 'ld+json', path: 'templates/' })]
      }),
      msg(5, sessions[2].id, 'tool', t - 26 * H - 75, {
        tool_call_id: 'call_b',
        tool_name: 'grep',
        content: JSON.stringify({ matches: 0 })
      }),
      msg(6, sessions[2].id, 'assistant', t - 26 * H - 70, {
        // A wide table: the phone chat must scroll it inside its own box, not the page.
        content: [
          'There is no JSON-LD block in the template, that is why the schema is missing. I will build in the product schema.',
          '',
          '| Page | Schema | Google test | Error | Fix | Owner | Deadline |',
          '| --- | --- | --- | --- | --- | --- | --- |',
          '| /products/x | none | failed | missing application/ld+json block | extend the template | Nim | Nov 28 |',
          '| /products/y | Product | warning | missing aggregateRating field | connect the reviews | Mira | Dec 2 |'
        ].join('\n'),
        finish_reason: 'stop'
      }),
      msg(7, sessions[2].id, 'user', t - 26 * H - 60, { content: 'OK, do it.' }),
      msg(8, sessions[2].id, 'assistant', t - 26 * H - 50, { content: 'Done, the staging check is still to come.', finish_reason: 'stop' })
    ],
    [sessions[3].id]: [
      msg(1, sessions[3].id, 'user', t - 2 * 24 * H - 40, { content: 'Give me ideas for the Black Friday ads.' }),
      msg(2, sessions[3].id, 'assistant', t - 2 * 24 * H - 30, {
        content: 'Three directions: **urgency** (limited offer), **value** (savings), **gift** (Christmas mood).',
        finish_reason: 'stop'
      }),
      msg(3, sessions[3].id, 'user', t - 2 * 24 * H - 20, { content: 'I like the gift direction, write 3 titles for it.' }),
      msg(4, sessions[3].id, 'assistant', t - 2 * 24 * H, {
        content: "1. This year's Christmas gift\n2. A gift that really makes them happy\n3. Surprise them at Black Friday prices",
        finish_reason: 'stop'
      })
    ],
    [sessions[4].id]: [
      msg(1, sessions[4].id, 'user', t - 3 * 24 * H - 30, { content: 'Look into why the blog template breaks on mobile.' }),
      msg(2, sessions[4].id, 'assistant', t - 3 * 24 * H - 20, {
        tool_calls: [call('call_n', 'read_file', { path: 'src/blog.css' })]
      }),
      msg(3, sessions[4].id, 'tool', t - 3 * 24 * H - 15, {
        tool_call_id: 'call_n',
        tool_name: 'read_file',
        content: JSON.stringify({ text: '.post { display:flex; }' })
      }),
      msg(4, sessions[4].id, 'assistant', t - 3 * 24 * H - 10, {
        content: 'The flex wrap is missing from the `.post` rule, I am fixing it.',
        finish_reason: 'stop'
      })
    ],
    [sessions[5].id]: [
      msg(1, sessions[5].id, 'user', t - 25 * 60, { content: 'Build the first article into the Acme site.' }),
      msg(2, sessions[5].id, 'assistant', t - 24 * 60, { content: 'In progress, the first article is in.', finish_reason: 'stop' }),
      msg(3, sessions[5].id, 'assistant', t - 20 * 60, { content: 'The second article comes next.', finish_reason: 'stop' })
    ],
    [sessions[6].id]: [
      msg(1, sessions[6].id, 'user', t - 3 * H - 10, { content: 'Morning summary.' }),
      msg(2, sessions[6].id, 'assistant', t - 3 * H, { content: 'Today: 3 approvals are waiting.', finish_reason: 'stop' })
    ]
  }
  // Short two-message transcripts for the bot sessions.
  for (const sess of sessions.slice(7)) {
    messages[sess.id] = [
      msg(1, sess.id, 'user', sess.last_active - 30, { content: `${sess.title}` }),
      msg(2, sess.id, 'assistant', sess.last_active, { content: sess.preview, finish_reason: 'stop' })
    ]
  }
  return { sessions, messages }
}

export function makeCron() {
  const t = nowS()
  const iso = (s) => new Date(s * 1000).toISOString()
  const jobs = [
    {
      id: 'cron_morning',
      name: 'Morning summary',
      prompt: "Sum up today's tasks and the ones waiting for approval.",
      schedule: { kind: 'cron', expr: '0 8 * * *', display: 'every day 8:00' },
      schedule_display: 'every day 8:00',
      enabled: true,
      state: 'scheduled',
      next_run_at: iso(t + 20 * H),
      last_run_at: iso(t - 3 * H),
      last_error: null,
      latest_execution: { id: 'ex1', status: 'success', claimed_at: iso(t - 3 * H), error: null },
      live_execution: null,
      profile: 'default',
      profile_name: 'Nisso',
      is_default_profile: true
    },
    {
      id: 'cron_weekly',
      name: 'Weekly report (Monday)',
      prompt: 'Make the weekly report from the traffic data.',
      schedule: { kind: 'cron', expr: '0 9 * * 1', display: 'Mondays 9:00' },
      schedule_display: 'Mondays 9:00',
      enabled: true,
      state: 'scheduled',
      next_run_at: iso(t + 5 * 24 * H),
      last_run_at: iso(t - 2 * 24 * H),
      last_error: null,
      latest_execution: { id: 'ex2', status: 'success', claimed_at: iso(t - 2 * 24 * H), error: null },
      live_execution: null,
      profile: 'abby',
      profile_name: 'Abby',
      is_default_profile: false
    }
  ]
  const run = (id, title, preview, ago, profile, jobId) => ({
    id,
    source: 'cron',
    title,
    preview,
    started_at: t - ago - 120,
    ended_at: t - ago,
    last_active: t - ago,
    message_count: 2,
    cron_job_id: jobId,
    cron_execution_id: `ex_${id}`,
    is_active: false,
    scheduler_owned: true,
    profile
  })
  const runs = {
    cron_morning: [
      run('20261124_060000_c1c2c3', 'Morning summary', 'Today: 3 approvals are waiting.', 3 * H, 'default', 'cron_morning'),
      run('20261123_060000_c0c0c1', 'Morning summary', 'Today: 1 blocked task.', 27 * H, 'default', 'cron_morning')
    ],
    cron_weekly: [
      run('20261122_070000_w1w2w3', 'Weekly report (Monday)', 'The W47 report is ready.', 2 * 24 * H, 'abby', 'cron_weekly')
    ]
  }
  return { jobs, runs }
}

/** Skills, MCP servers, memory entries and the model config for managing the engine. */
export function makeAdmin() {
  const skill = (name, description, category, provenance, usage, content, extra = {}) => ({
    name,
    description,
    category,
    enabled: true,
    locked: false,
    usage,
    provenance,
    content,
    ...extra
  })
  const md = (name, title, body) => `---\nname: ${name}\ndescription: ${title}\n---\n\n# ${title}\n\n${body}\n`
  const skills = [
    skill('web-research', 'Web research with sources', 'research', 'agent', 14, md('web-research', 'Web research with sources', 'Always look for at least three independent sources, and note their dates.')),
    skill('invoicing', 'Issue and check invoices', 'finance', 'agent', 6, md('invoicing', 'Issue and check invoices', 'Before issuing one, check the tax number and the payment deadline.')),
    skill('seo-audit', 'Page-level SEO audit', 'marketing', 'hub', 3, md('seo-audit', 'Page-level SEO audit', 'Title, meta description, H1, internal links, Core Web Vitals.')),
    skill('pdf', 'Read and make PDFs', 'documents', 'bundled', 22, md('pdf', 'Read and make PDFs', 'Extract text, merge, watermark.')),
    skill('git-workflow', 'Git branches and PRs', 'dev', 'bundled', 0, md('git-workflow', 'Git branches and PRs', 'Feature branch, small commits, PR description.'), { enabled: false })
  ]
  const mcp = [
    { name: 'github', transport: 'stdio', url: null, command: 'github-mcp-server', args: ['stdio'], env: { GITHUB_TOKEN: '***' }, auth: null, enabled: true, tools: { exclude: ['delete_repository'] }, source: 'config', plugin: null },
    { name: 'notion', transport: 'http', url: 'https://mcp.notion.com/mcp', command: null, args: [], env: {}, auth: 'oauth', enabled: false, tools: { include: ['search', 'fetch'], resources: false }, source: 'config', plugin: null },
    { name: 'kanban', transport: 'stdio', url: null, command: 'hermes-kanban-mcp', args: [], env: {}, auth: null, enabled: true, tools: null, source: 'plugin', plugin: 'kanban' }
  ]
  const memories = [
    { source: 'memory', body: 'Anna wants answers in English, in an informal tone.' },
    { source: 'memory', body: 'Invoice numbers start with SAMPLE-.' },
    { source: 'memory', body: 'The weekly report goes out on Monday at 7 am.\nThe report always has a W number.' },
    { source: 'profile', body: 'Lives in Lisbon, time zone Europe/Lisbon.' },
    { source: 'profile', body: 'Likes short answers that get to the point.' }
  ]
  const model = { provider: 'anthropic', model: 'claude-opus-5-5' }
  const providers = [
    { slug: 'anthropic', name: 'Anthropic', is_user_defined: false, models: ['claude-opus-5-5', 'claude-opus-5-5-max', 'claude-sonnet-5-5', 'claude-haiku-4-5'] },
    { slug: 'openrouter', name: 'OpenRouter', is_user_defined: false, models: ['openai/gpt-5.5', 'google/gemini-3-pro'] }
  ]
  /** The model that answers confirm_required until confirm_expensive_model is sent. */
  const expensive = new Set(['claude-opus-5-5-max'])
  return { skills, mcp, memories, model, providers, expensive }
}

/**
 * Dev only (MOCK_DEMO_SETTINGS=1): skills, MCP servers and memory entries shaped like the approved Settings design,
 * for visual checks. The default fixtures stay what the tests expect.
 */
export function applySettingsDemo(admin) {
  const md = (name, title, body) => `---\nname: ${name}\ndescription: ${title}\n---\n\n# ${title}\n\n${body}\n`
  const skill = (name, description, category, provenance, usage, extra = {}) => ({ name, description, category, enabled: true, locked: false, usage, provenance, content: md(name, description, 'Short steps that can be checked.'), ...extra })
  admin.skills.splice(0, admin.skills.length,
    skill('owner-tone', "The owner's written tone for emails and quotes", 'Marketing', 'agent', 41),
    skill('copywriting', 'Landing page and ad copy', 'Marketing', 'agent', 18),
    skill('visual-check', 'Screenshot check after a Next.js change', 'Development', 'hub', 7),
    skill('diagram-maker', 'Architecture diagrams in HTML', 'Development', 'hub', 2, { enabled: false }),
    skill('project-breakdown', 'Break a project into Kanban cards', null, 'bundled', 12, { locked: true })
  )
  const srv = (name, transport, tools, extra = {}) => ({ name, transport, url: transport === 'http' ? `https://${name}.test/mcp` : null, command: transport === 'stdio' ? `${name}-mcp` : null, args: [], env: {}, auth: null, enabled: true, tools, source: 'config', plugin: null, ...extra })
  admin.mcp.splice(0, admin.mcp.length,
    srv('acme-crm', 'http', { include: ['task_list', 'customer_search', 'invoice_list', ...Array.from({ length: 13 }, (_, i) => `tool_${i}`)] }),
    srv('gmail', 'stdio', null),
    srv('webstats', 'http', { exclude: ['logout'] }, { source: 'plugin', plugin: 'webstats' }),
    srv('google-calendar', 'stdio', null)
  )
  admin.memories.splice(0, admin.memories.length,
    { source: 'memory', body: 'Wants the weekly reports by Monday 8:00' },
    { source: 'memory', body: 'Quotes to Acme always go out with net prices' },
    { source: 'profile', body: 'Anna: likes short, informal answers' }
  )
}

/**
 * The owner's projects as the app keeps them (`<userData>/nisso-projects.json`), linked to the sessions, jobs and boards
 * above: two active projects, an archived one, items without a project and one proposal of a bot that waits.
 */
export function makeProjects() {
  const ms = Date.now()
  const D = 24 * H * 1000
  const project = (id, name, color, description, extra = {}) => ({
    id,
    slug: name.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
    name,
    color,
    description,
    folder: name.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
    board: null,
    createdBy: null,
    createdAt: ms - 10 * D,
    updatedAt: ms - 2 * D,
    archived: false,
    ...extra
  })
  return {
    v: 1,
    enabled: true,
    projects: [
      project('p_mock_fair', 'Spring fair', '#2f7d4f', 'Our stand at the spring fair in March: banner, flyers and the booking of the stand.', { board: 'clients' }),
      project('p_mock_blog', 'Acme blog', '#126fd4', 'The new blog of Acme: template, the first articles and their images. Everything goes out in English.'),
      project('p_mock_bf', 'Black Friday campaign', '#b3261e', 'Last year\'s Black Friday ads.', { archived: true, createdAt: ms - 30 * D })
    ],
    links: {
      'session:default/20261123_164501_d4e5f6': 'p_mock_fair',
      'job:abby/cron_weekly': 'p_mock_fair',
      'session:nim/20261121_083000_ddeeff': 'p_mock_blog',
      'session:nim/20261120_101500_n0n0n1': 'p_mock_blog',
      'task:product/t_bl2': 'p_mock_blog',
      'task:product/t_mx48': 'p_mock_blog',
      'session:default/20261122_142233_aabbcc': 'p_mock_bf'
    },
    proposals: [
      {
        id: 'pp_mock_seo',
        profile: 'mira',
        session: '20261123_091500_m1m1m1',
        name: 'Blog SEO',
        color: '#5b5bd6',
        description: 'Keywords and meta descriptions for the blog posts, and the weekly SEO report.',
        items: [
          { kind: 'session', key: 'mira/20261123_091500_m1m1m1' },
          { kind: 'session', key: 'mira/20261122_111500_m2m2m2' },
          { kind: 'task', key: 'product/t_sch1' }
        ],
        docs: [],
        titles: { 'product/t_sch1': 'Collect the Search Console errors' },
        status: 'waiting',
        at: ms - 3 * H * 1000
      }
    ]
  }
}
