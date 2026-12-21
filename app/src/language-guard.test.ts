// @vitest-environment node
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * Language guard. Everything in the source is English: code, comments, tests, scripts and their output. Hungarian is
 * an optional UI language, so it stands in `src/locales/hu`, and in the places below, where the code has to know it.
 * `i18n-guard.test.ts` looks closer at the text literals of the app; this one reads every line of every file.
 */
const ROOT = join(__dirname, '..')

/** Letters that only Hungarian writes among the languages here, then the ones it shares, then its opening quote. */
const ACCENTED = /[őűŐŰ]|[áéíóöúüÁÉÍÓÖÚÜ]|„/

/**
 * Hungarian words that are written without an accent (or often typed without it) and are neither English words nor
 * names of anything here. Whole words only; a short word that English, a file format or a shell also has is left out.
 */
const WORDS = [
  'nincs', 'nincsenek', 'igen', 'rendben', 'melyik', 'tegnap', 'tegnapi', 'holnap', 'minden', 'mindig', 'hogy', 'hogyan', 'mert', 'csak', 'vagy',
  'lesz', 'legyen', 'valami', 'valaki', 'ilyen', 'olyan', 'annak', 'ennek', 'neked', 'nekem', 'neki', 'majd', 'egyszer', 'nagyon', 'szerint', 'ezt', 'azt',
  'szia', 'koszi', 'koszonom', 'dolgozik', 'dolgozzon', 'mehet', 'megvan', 'kihagytad', 'mutasd', 'olvasd', 'kattints', 'jelentkezz', 'indul',
  'termek', 'termekek', 'riport', 'riportot', 'jegyzet', 'jelentes', 'sablon', 'feladat', 'feladatok', 'feladata', 'ugyfel', 'ugyfelek', 'partnerek',
  'szamla', 'szamlak', 'szamlazas', 'kampany', 'hirdetes', 'hirdetesek', 'botok', 'botnak', 'botot', 'csapat', 'ugynok', 'vendeg', 'meghivo',
  'fajl', 'fajlok', 'mappa', 'dokumentum', 'dokumentumok', 'cikk', 'cikkek', 'lista', 'oldal', 'oldala', 'oldalon', 'sorok', 'tartalom', 'szoveg',
  'beallitas', 'beallitasok', 'skillek', 'commitok', 'artifactok', 'sessionok', 'appok', 'kulcs', 'kulcsot', 'titok', 'utasitas', 'szabaly', 'szabalyok',
  'hiba', 'motorhiba', 'kimenet', 'csonkolva', 'karakter', 'reszletek', 'mentve', 'rejtve', 'bekapcsolva', 'automatikus', 'magyar', 'magyarul',
  'hetfo', 'kedd', 'szerda', 'csutortok', 'pentek', 'szombat', 'vasarnap', 'honap', 'heti', 'havi', 'napi', 'hetente', 'naponta', 'perc', 'perce', 'reggel',
  'elso', 'masodik', 'harmadik', 'negyedik', 'utolso', 'kovetkezo', 'osszes', 'semmi', 'teljes', 'sajat', 'egyedi', 'ingyen', 'tulajdonos', 'gazda', 'kutatas', 'kek', 'zold'
]
const WORD = new RegExp(`(?<![\\p{L}\\d])(?:${WORDS.join('|')})(?![\\p{L}\\d])`, 'giu')

/**
 * Where Hungarian stays, file by file, with the reason. `'all'` is for files whose subject is Hungarian text; elsewhere
 * the pattern names what may stand there. A new entry needs a reason that is not convenience.
 */
const ALLOWED: [file: RegExp, allowed: RegExp | 'all', reason: string][] = [
  // The optional UI language
  [/^src\/locales\/hu\//, 'all', 'the Hungarian UI'],
  [/^src\/(?:i18n-guard|language-guard)\.test\.ts$/, 'all', 'the word lists of the guards'],
  [/^src\/(?:main|shared)\/i18n-copy\.test\.ts$|^src\/shared\/i18n\/(?:i18n|errors)\.test\.ts$|^src\/main\/files\/fs-service\.test\.ts$|^src\/core\/homebase\/items\.test\.ts$|^src\/shared\/bot-templates\.test\.ts$/, 'all', 'check the Hungarian UI next to the English one'],
  [/^src\/renderer\/(?:cron\/cron(?:Text|Expr|Cal)|ui\/(?:messageTime|relativeTime)|home\/brief)\.test\.ts$/, 'all', 'Hungarian dates and schedules (word order, suffixes)'],
  [/^src\/shared\/i18n\/format\.ts$/, /december 8\., kedd/g, 'an example of the Hungarian date format'],
  [/^src\/renderer\/docs\/(?:ConflictView\.tsx|DocEditor\.test\.tsx)$/, /\}á?é+`|'(?:Miráé|Nimé|Bené)'/g, 'the Hungarian possessive suffix'],
  [/^src\/renderer\/docs\/engine\.ts$/, /keys: '[^']*'/g, 'Hungarian search words of the block menu'],
  [/^src\/renderer\/(?:i18n\/I18nProvider|mobile\/language|onboarding\/Onboarding|settings\/GeneralSection)\.test\.tsx$|^scripts\/release\/publish\.test\.mjs$/, /\bMagyar\b|\bAutomatikus\b/g, 'the language switch'],
  [/^src\/renderer\/guest\/StrangerFiles\.tsx$/, /„/g, 'Hungarian quotes around a file name in a chat'],

  [/^src\/core\/dictation\/model\.test\.ts$/, /nézd át a tegnapi ajánlatot/g, 'a spoken Hungarian sentence that has to be recognised'],

  // Stored or sent by a version that is already out
  [/^src\/shared\/(?:docs|legacy-names)\.ts$|^src\/main\/prefs\.test\.ts$/, /'(?:\w+ d|D)okumentumok'/g, 'the label of the documents folder in prefs.json'],
  [/^src\/renderer\/lib\/storage-migration(?:\.test)?\.ts$/, /Általános|Beállítások|Skillek/g, 'tab names that were stored, mapped to ids'],
  [/^src\/renderer\/docs\/format(?:\.test)?\.ts$/, /\b(?:kek|zold|rozsa|ejjel|arany|lila)\b/g, 'cover names in the front matter of existing documents'],
  [/^src\/shared\/inbox\.ts$/, /\(gombbal válaszoltál\)/g, 'a stored reply marker'],
  [/^src\/shared\/media(?:\.test)?\.ts$/, /ez a chatfelület .*?küldj: ?|abszolút\/útvonal \(soronként egyet\), ne írd, hogy nem tudod csatolni\.\]/g, 'the note in old transcripts, taken out when shown'],
  [/^src\/(?:shared\/signals(?:\.test)?|main\/skills\/inbox-signals-skill\.test|main\/inbox\/store\.test)\.ts$/, /vault-kulcs/g, 'the signal format of older skills and stored items'],
  [/^src\/shared\/admin\.ts$/, /⟨részletek⟩/g, 'a separator between the parts of the app, never shown'],
  [/^src\/shared\/vault\.ts$|^src\/main\/vault\/(?:cli|service)\.test\.ts$/, /'zárolva'/g, 'a status code between the parts of the app, never shown'],

  // Reads text that a Hungarian user or bot wrote
  [/^src\/main\/(?:mcp\/inbox-tools|chat\/slash)\.ts$|^src\/renderer\/bots\/create\/CreateProgress\.tsx$/, /jelsz\(\?:ó\|o\|av\)|\|kulcs\)|\(\?:használat\||\/másik gateway\|/g, 'patterns that know both languages'],
  [/^src\/main\/inbox\/cron-poller\.ts$|^src\/renderer\/(?:bots\/overview\/deriveOverview\.ts|tasks\/TaskPanel\.tsx)$/, /\|hiba\b/g, 'a status word of older bots'],
  [/^src\/shared\/bot-templates\.ts$/, /'magyar-humanizer'/g, 'the name of a skill'],
  [/^engine\/plugins\/nisso_fetch\/selftest\.py$/, /Cím|árvíztűrő tükörfúrógép/g, 'the page reader self-test: a Hungarian page in a legacy encoding'],
  [/^engine\/plugins\/nisso_memory\//, 'all', 'the memory understands Hungarian: dates, stop words, guards and the evaluation corpus'],
  [/^engine\/tests\//, 'all', 'test the Hungarian side of the memory (see engine/tests/conftest.py)'],
  [/^scripts\/engine\/(?:memory_measure\.py|build-pack\.sh)$/, 'all', 'measure the multilingual embedder with Hungarian sentences'],

  // Text with accents as data: names, sorting, encodings
  [/\.test\.tsx?$/, /Kovács Anna(?: Mária)?|Zoltán|básil|Pénzügy Bot|Árvíztűrő Tükörfúrógép|arvizturo-tukorfurogep/g, 'names with accents'],
  [/\.test\.tsx?$/, /árvíztűrő[- ]tükörfúrógép|[áÁ]rvíztűrő|árv(?:íz)?\b|Képernyőfotó|Éves(?: (?:plan|jelentés))?|ártatlan|[kK]ép(?= ?[.(&#])|kép \(a\)|\b(?:név|NÉV)(?=[ .])|'Név'|\bvége(?=\.\.)|\bj ö(?=\.pdf)|[&] ő|Code-ő_9|'[őűéáÁ]'|ő is two|[$'`]ű\+?/g, 'file names and text beyond ASCII'],
  [/\.test\.tsx?$|^src\/shared\/bots\.ts$/, /\^ű\+|\bCafé(?= )|\/\[[áéíóöőúüűÁÉÍÓÖŐÚÜŰ]+\]\//g, 'a check for accents'],
  [/^src\/main\/prompts-en\.test\.ts$/, /const said = .*/g, "the owner's words reach the bot as they were typed"],
  [/^src\/shared\/forbidden-text\.cases\.json$/, /árvíztűrő/g, 'text beyond ASCII'],
  [/^scripts\/engine\/(?:fixtures\/pip-licenses\.json|notices\.test\.mjs)$/, /Sebastián Ramírez/g, 'an author'],
  [/^scripts\/engine\/npm-licenses\/sherpa-onnx\.Apache-2\.0\.txt$/, /Daniel Müllner|Björn Hoehrmann/g, 'authors in a licence']
]

const VENDORED = /^engine\/(?:plugins\/claude-subscription-directsdk|importer\/vendor)\//
const TEXT = /\.(?:ts|tsx|mts|js|mjs|cjs|sh|py|css|html|json|jsonl|md|txt|yml|yaml|toml|plist|service|entitlements)$/
/** Licences and the pinned packages of others. */
const OTHERS = /^(?:pnpm-lock\.yaml|scripts\/engine\/(?:model-licenses\/|.*requirements.*\.txt$))/

function hungarian(file: string, text: string): string[] {
  const allowed = ALLOWED.filter(([f]) => f.test(file)).map(([, a]) => a)
  if (allowed.includes('all')) return []
  const out: string[] = []
  text.split('\n').forEach((line, i) => {
    const bare = line.replace(/\\[nrt]/g, ' ')
    if (!ACCENTED.test(bare) && bare.search(WORD) < 0) return
    const rest = (allowed as RegExp[]).reduce((l, p) => l.replace(p, ''), bare)
    if (ACCENTED.test(rest) || rest.search(WORD) >= 0) out.push(`${file}:${i + 1}: ${line.trim().slice(0, 160)}`)
  })
  return out
}

const files = execFileSync('git', ['ls-files', '-co', '--exclude-standard', '.'], { cwd: ROOT, encoding: 'utf8' })
  .split('\n')
  .filter((f) => TEXT.test(f) && !VENDORED.test(f) && !OTHERS.test(f))

const read = (f: string): string => {
  try {
    return readFileSync(join(ROOT, f), 'utf8')
  } catch {
    return '' // deleted, not committed yet
  }
}

describe('language guard', () => {
  it('sees what it is for', () => {
    const bad = ['// Ez a fájl', "test('a gomb működik')", 'echo "kesz, minden rendben"', '/* „idézet” */', "name: 'heti-riport'", '# nincs ilyen', "x('Melyik?')", "it('Skillek: a\\nholnap')"]
    expect(hungarian('src/a.ts', bad.join('\n'))).toHaveLength(bad.length)
    const fine = ["// It's “quoted” – and fine…", "const list = 'a'", '// the last minute of the week', 'const perceived = 1']
    expect(hungarian('src/a.ts', fine.join('\n'))).toEqual([])
    // An exemption covers what it names, not the whole line.
    expect(hungarian('src/shared/vault.ts', "const a = 'zárolva'")).toEqual([])
    expect(hungarian('src/shared/vault.ts', "const a = 'zárolva' // ez így kell")).toHaveLength(1)
  })

  it('no Hungarian outside the locale files and the list above', () => {
    expect(files.flatMap((f) => hungarian(f, read(f)))).toEqual([])
  })

  it('every entry of the list is still needed', () => {
    const texts = files.map((f) => [f, read(f)] as const)
    const unused = ALLOWED.filter(([file, allowed]) => !texts.some(([f, t]) => file.test(f) && (allowed === 'all' ? ACCENTED.test(t) || t.search(WORD) >= 0 : t.search(allowed) >= 0)))
    expect(unused.map(([f]) => f.source)).toEqual([])
  })
})
