import { spawn } from 'node:child_process'
import fs from 'node:fs'
import { join } from 'node:path'
import { LocalizedError } from '../../shared/i18n/errors'
import type { Exec } from '../exec'

/**
 * The Hindsight database of one machine (pg0's own Postgres under the engine dir) and its replication to the other
 * machine. The home publishes, the copy subscribes; both ends only ever listen on 127.0.0.1 (the tunnel carries it).
 */

/** The publication, the slot and the subscription share this name. */
export const LINK = 'nisso_memory'
/** Each machine's own: never copied over by the replication, never compared. */
export const OWN_TABLES: readonly string[] = ['alembic_version', 'audit_log', 'llm_requests', 'bank_stats_cache']
/** A copy that stays away longer than this much new data is copied again: it must not fill the home's disk. */
export const KEEP_WAL = '4GB'
/** The apply worker finds a deleted link through the first usable index: these two match nearly every row. */
const COARSE_INDEXES = ['idx_memory_links_entity', 'idx_memory_links_bank_id_link_type']

export interface ConnInfo {
  port: number
  user: string
  password: string
  db: string
}

export interface LinkState {
  /** The copy is connected now. */
  active: boolean
  /** The slot fell behind `KEEP_WAL` and is gone: only a new copy helps. */
  lost: boolean
  behindBytes: number
}

const SQL_MS = 120_000
const COPY_MS = 60 * 60_000
const ident = (s: string): string => `"${s.replace(/"/g, '""')}"`
const lit = (s: string): string => `'${s.replace(/'/g, "''")}'`
/** libpq's own quoting inside a conninfo string. */
const connValue = (s: string): string => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
const LSN = /^[0-9A-F]+\/[0-9A-F]+$/
const own = OWN_TABLES.map(lit).join(',')

export const connString = (c: ConnInfo, port = c.port): string =>
  `host=127.0.0.1 port=${port} user=${connValue(c.user)} password=${connValue(c.password)} dbname=${connValue(c.db)} connect_timeout=10 keepalives_idle=15 keepalives_interval=5 keepalives_count=3`

export type MemoryPg = ReturnType<typeof memoryPg>

export function memoryPg(o: { pg0Dir: string; exec: Exec }) {
  const instance = (): Record<string, unknown> => {
    try {
      return JSON.parse(fs.readFileSync(join(o.pg0Dir, 'instances', 'hindsight', 'instance.json'), 'utf8')) as Record<string, unknown>
    } catch {
      throw new LocalizedError('memhome.noDatabase')
    }
  }
  const tool = (name: string): string => {
    const root = join(o.pg0Dir, 'installation')
    const want = String(instance().version ?? '')
    const dirs = [want, ...(fs.existsSync(root) ? fs.readdirSync(root) : [])].filter(Boolean)
    const hit = dirs.map((d) => join(root, d, 'bin', name)).find((f) => fs.existsSync(f))
    if (!hit) throw new LocalizedError('homebase.pgToolsMissing')
    return hit
  }
  const conn = (): ConnInfo => {
    const i = instance()
    const port = Number(i.port)
    if (!Number.isInteger(port) || port <= 0) throw new LocalizedError('memhome.noDatabase')
    return { port, user: String(i.username ?? 'hindsight'), password: String(i.password ?? ''), db: String(i.database ?? 'hindsight') }
  }
  const env = (c: ConnInfo, db = c.db): NodeJS.ProcessEnv => ({
    PATH: process.env.PATH, HOME: process.env.HOME, LC_ALL: 'C', PGHOST: '127.0.0.1', PGPORT: String(c.port), PGUSER: c.user, PGPASSWORD: c.password, PGDATABASE: db, PGCONNECT_TIMEOUT: '10', PGAPPNAME: 'nisso'
  })
  const run = async (name: string, args: string[], x: { db?: string; stdin?: string; timeoutMs?: number } = {}): Promise<string> => {
    const c = conn()
    const r = await o.exec(tool(name), args, { env: env(c, x.db), stdin: x.stdin, timeoutMs: x.timeoutMs ?? SQL_MS })
    // The first error line only; the statements hold a password.
    if (r.code !== 0) throw new Error(`${name} failed (${r.code}): ${(r.stderr.split('\n').find((l) => /ERROR|FATAL|error:/.test(l)) ?? r.stderr.trim()).slice(0, 300)}`)
    return r.stdout.trim()
  }
  /** Over stdin: nothing of it shows in the process list. */
  const sql = (text: string, x: { db?: string; timeoutMs?: number } = {}): Promise<string> => run('psql', ['-XAtq', '-v', 'ON_ERROR_STOP=1', '-f', '-'], { ...x, stdin: text })
  const tables = `select format('%I',tablename) t from pg_tables where schemaname='public' and tablename not in (${own}) order by 1`
  const lines = (s: string): string[] => s.split('\n').filter(Boolean)

  const self = {
    conn,
    sql,
    async ready(): Promise<boolean> {
      try {
        return (await sql('select 1', { timeoutMs: 10_000 })) === '1'
      } catch {
        return false
      }
    },
    /** The settings the replication needs; true when Postgres must restart for them. */
    async configure(): Promise<boolean> {
      if ((await sql(`select current_setting('wal_level')||' '||current_setting('max_slot_wal_keep_size')`)) === `logical ${KEEP_WAL}`) return false
      await sql(`alter system set wal_level = 'logical';\nalter system set max_slot_wal_keep_size = '${KEEP_WAL}';\nselect pg_reload_conf();`)
      return (await sql(`select current_setting('wal_level')`)) !== 'logical'
    },
    /** The database's version, the same on both or nothing may flow. */
    schema: (): Promise<string> => sql('select version_num from alembic_version'),

    // ---- the home's end ----
    async publish(): Promise<void> {
      await sql(`do $$ declare r record; begin
 for r in select c.oid::regclass t from pg_class c join pg_namespace n on n.oid=c.relnamespace
  where n.nspname='public' and c.relkind='r' and c.relreplident<>'f' and not exists(select 1 from pg_index i where i.indrelid=c.oid and i.indisprimary)
 loop execute format('alter table %s replica identity full', r.t); end loop;
 if not exists(select 1 from pg_publication where pubname='${LINK}') then execute 'create publication ${LINK}'; end if;
 execute (select 'alter publication ${LINK} set table '||string_agg(t,', ') from (${tables}) x);
end $$;`)
    },
    /**
     * The whole database as it is at one moment, and a slot that keeps everything written after that moment. Only reads
     * the memories; the bots go on writing meanwhile.
     */
    async exportTo(file: string): Promise<void> {
      await self.dropSlot()
      const c = conn()
      const child = spawn(tool('psql'), ['-XAtq', '-v', 'ON_ERROR_STOP=1', `replication=database dbname=${connValue(c.db)}`], { env: env(c), stdio: ['pipe', 'pipe', 'pipe'] })
      try {
        const snapshot = await new Promise<string>((done, fail) => {
          let out = ''
          let err = ''
          const timer = setTimeout(() => fail(new Error('the slot took too long')), SQL_MS)
          child.stdout.setEncoding('utf8').on('data', (d: string) => {
            out += d
            const m = new RegExp(`^${LINK}\\|[^|]*\\|([0-9A-F-]+)\\|`, 'm').exec(out)
            if (m) {
              clearTimeout(timer)
              done(m[1])
            }
          })
          child.stderr.setEncoding('utf8').on('data', (d: string) => (err += d))
          child.on('error', fail)
          child.on('close', () => {
            clearTimeout(timer)
            fail(new Error(`the slot could not be made: ${err.trim().slice(0, 300)}`))
          })
          child.stdin.on('error', () => undefined)
          child.stdin.write(`CREATE_REPLICATION_SLOT ${LINK} LOGICAL pgoutput (SNAPSHOT 'export');\n`)
        })
        await run('pg_dump', ['-Fc', '-Z1', '--no-owner', '--no-publications', '--no-subscriptions', `--snapshot=${snapshot}`, '-f', file], { timeoutMs: COPY_MS })
        fs.chmodSync(file, 0o600)
      } catch (e) {
        child.kill()
        await self.dropSlot().catch(() => undefined)
        throw e
      } finally {
        child.stdin.end()
      }
    },
    /** A slot from now on (at a switch: nothing is written in between). */
    async makeSlot(): Promise<void> {
      await self.dropSlot()
      await sql(`select 1 from pg_create_logical_replication_slot('${LINK}','pgoutput')`)
    },
    async dropSlot(): Promise<void> {
      await sql(`select pg_terminate_backend(active_pid) from pg_replication_slots where slot_name='${LINK}' and active_pid is not null`)
      for (let i = 0; ; i++) {
        try {
          await sql(`select pg_drop_replication_slot(slot_name) from pg_replication_slots where slot_name='${LINK}'`)
          return
        } catch (e) {
          if (i >= 10) throw e
          await new Promise((r) => setTimeout(r, 500))
        }
      }
    },
    /** null: there is no slot. */
    async link(): Promise<LinkState | null> {
      const r = await sql(`select active,coalesce(wal_status,'lost')='lost',coalesce(pg_wal_lsn_diff(pg_current_wal_lsn(),confirmed_flush_lsn),0)::bigint from pg_replication_slots where slot_name='${LINK}'`)
      if (!r) return null
      const [active, lost, behind] = r.split('|')
      return { active: active === 't', lost: lost === 't', behindBytes: Number(behind) }
    },
    position: (): Promise<string> => sql('select pg_current_wal_lsn()'),
    async reached(lsn: string): Promise<boolean> {
      if (!LSN.test(lsn)) throw new Error('bad position')
      return (await sql(`select confirmed_flush_lsn >= '${lsn}'::pg_lsn from pg_replication_slots where slot_name='${LINK}'`)) === 't'
    },

    // ---- the copy's end ----
    /** Lays a dump down beside the present database and swaps the two; the replaced one is kept until the next time. */
    async restoreFrom(file: string): Promise<void> {
      const db = conn().db
      const [fresh, old] = [`${db}_new`, `${db}_old`]
      const admin = { db: 'postgres' }
      await self.unsubscribe().catch(() => undefined)
      await sql(`drop database if exists ${ident(fresh)} with (force);\ncreate database ${ident(fresh)} template template0;`, admin)
      await run('pg_restore', ['--no-owner', '--no-publications', '--no-subscriptions', '--exit-on-error', '-j', '4', '-d', fresh, file], { db: fresh, timeoutMs: COPY_MS })
      await self.orderIndexes(fresh)
      await sql('analyze', { db: fresh, timeoutMs: COPY_MS })
      // Connections of a running Hindsight end here; it starts again afterwards.
      const kick = (d: string): string => `select pg_terminate_backend(pid) from pg_stat_activity where datname=${lit(d)} and pid<>pg_backend_pid();`
      await sql(`drop database if exists ${ident(old)} with (force);\n${kick(db)}\nalter database ${ident(db)} rename to ${ident(old)};\n${kick(fresh)}\nalter database ${ident(fresh)} rename to ${ident(db)};`, admin)
    },
    /** See COARSE_INDEXES: made again, so that they come last. Changes no data; does nothing when they already are. */
    async orderIndexes(db?: string): Promise<void> {
      const names = COARSE_INDEXES.map(lit).join(',')
      await sql(`do $$ declare r record; lastfine oid; begin
 select max(i.indexrelid) into lastfine from pg_index i join pg_class c on c.oid=i.indexrelid where i.indrelid=to_regclass('public.memory_links') and c.relname not in (${names});
 for r in select c.oid::regclass n, pg_get_indexdef(c.oid) d from pg_index i join pg_class c on c.oid=i.indexrelid
  where i.indrelid=to_regclass('public.memory_links') and c.relname in (${names}) and c.oid<lastfine order by c.relname
 loop execute 'drop index '||r.n; execute r.d; end loop;
end $$;`, { db, timeoutMs: COPY_MS })
    },
    async subscribe(home: ConnInfo, viaPort: number): Promise<void> {
      await self.unsubscribe()
      await sql(`create subscription ${LINK} connection ${lit(connString(home, viaPort))} publication ${LINK} with (create_slot=false, slot_name='${LINK}', copy_data=false, disable_on_error=false);`)
    },
    /** The tunnel's port or the home's password changed: the same subscription with the new address. */
    async reconnect(home: ConnInfo, viaPort: number): Promise<void> {
      const want = connString(home, viaPort)
      await sql(`do $$ begin if exists(select 1 from pg_subscription where subname='${LINK}' and subconninfo<>${lit(want)}) then execute ${lit(`alter subscription ${LINK} connection ${lit(want)}`)}; end if; end $$;`)
    },
    async subscribed(): Promise<boolean> {
      return (await sql(`select count(*) from pg_subscription where subname='${LINK}' and subdbid=(select oid from pg_database where datname=current_database())`)) === '1'
    },
    /** How often what came over could not be written here (a row that is there already): it is tried again for ever. */
    async applyErrors(): Promise<number> {
      return Number((await sql(`select coalesce(sum(apply_error_count),0) from pg_stat_subscription_stats where subname='${LINK}'`)) || 0)
    },
    /** Without asking the other end: it may be gone. Its slot is dropped there. */
    async unsubscribe(): Promise<void> {
      if (!(await self.subscribed())) return
      await sql(`alter subscription ${LINK} disable;\nalter subscription ${LINK} set (slot_name = none);\ndrop subscription ${LINK};`)
    },

    // ---- both ----
    async counts(): Promise<Record<string, number>> {
      const r = await sql(`select string_agg(format('select %L,count(*) from %s',t,t),' union all ') from (${tables}) x`)
      const out: Record<string, number> = {}
      for (const l of lines(await sql(r))) {
        const [t, n] = l.split('|')
        out[t] = Number(n)
      }
      return out
    },
    /** Numbers handed out so far; the replication does not carry them. */
    async sequences(): Promise<Record<string, number>> {
      const out: Record<string, number> = {}
      for (const l of lines(await sql(`select sequencename,coalesce(last_value,0) from pg_sequences where schemaname='public'`))) {
        const [n, v] = l.split('|')
        out[n] = Number(v)
      }
      return out
    },
    /** Never backwards. */
    async raiseSequences(s: Record<string, number>): Promise<void> {
      for (const [n, v] of Object.entries(s)) {
        if (!Number.isSafeInteger(v) || v <= 0) continue
        await sql(`select setval(to_regclass(${lit(`public.${ident(n)}`)}), greatest(${v}, coalesce((select last_value from pg_sequences where schemaname='public' and sequencename=${lit(n)}),0)));`)
      }
    },
    /** Index definitions by name: Hindsight makes some for each new bank, and the replication carries no such thing. */
    async indexes(): Promise<Record<string, string>> {
      const out: Record<string, string> = {}
      for (const l of lines(await sql(`select json_build_array(indexname,indexdef) from pg_indexes where schemaname='public' and tablename not in (${own})`))) {
        const [n, d] = JSON.parse(l) as [string, string]
        out[n] = d
      }
      return out
    },
    async addIndexes(want: Record<string, string>): Promise<number> {
      const have = await self.indexes()
      const missing = Object.entries(want).filter(([n, d]) => !(n in have) && /^CREATE (UNIQUE )?INDEX [^;]+$/.test(d))
      for (const [, d] of missing) await sql(d, { timeoutMs: COPY_MS })
      return missing.length
    }
  }
  return self
}

/** What the two hold differently: `table: here/there`, empty when level. */
export function differences(a: Record<string, number>, b: Record<string, number>): string[] {
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((t) => a[t] !== b[t]).map((t) => `${t}: ${a[t] ?? '-'}/${b[t] ?? '-'}`)
}
