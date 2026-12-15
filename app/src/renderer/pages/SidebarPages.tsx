import { useEffect, useMemo, useState } from "react";
import type { SessionListItem } from "../../shared/chat";
import { UsagePanel } from "../bots/UsagePanel";
import { useBotList } from "../hooks/useBotNames";
import { useT } from "../i18n/I18nProvider";
import { usePane } from "../pane/store";
import {
  SessionList,
  sessionTitle,
  visibleSource,
} from "../sessions/SessionList";
import { ConversationsPage, type RowFilter } from "../sessions/ConversationsPage";
import { SourceIcon } from "../sessions/SourceIcon";
import { useProjects } from "../projects/useProjects";
import { unreadStore, useUnread } from "../sessions/unread";
import { relativeTime } from "../ui/relativeTime";
import { useNav } from "../shell/Nav";
import { usePaneHost } from "../shell/PaneHost";
import { usePaneStore } from "../pane/store";
import "../shell/sidebar.css";
import { botLabel, MAIN_BOT_NAME } from "../../shared/main-bot";

const ALL = "all";

/** Newest conversations of every bot (the main agent included), merged; `filter` narrows it to one bot. */
function AllBotsSessions({
  profiles,
  names,
  onOpen,
}: {
  profiles: string[];
  names: Record<string, string>;
  onOpen: (row: SessionListItem) => void;
}) {
  const { t } = useT();
  const [rows, setRows] = useState<SessionListItem[] | null>(null);
  const unread = useUnread();
  const key = profiles.join("|");
  useEffect(() => {
    let live = true;
    void Promise.all(
      profiles.map((p) =>
        Promise.resolve(
          window.nisso.sessions({ profile: p, offset: 0 }),
        ).catch(() => [] as SessionListItem[]),
      ),
    ).then((lists) => {
      if (!live) return;
      const merged = [
        ...new Map(
          lists.flat().map((r) => [`${r.profile}:${r.id}`, r]),
        ).values(),
      ].sort((a, b) => (b.lastActive ?? 0) - (a.lastActive ?? 0));
      unreadStore().noteRows(merged);
      setRows(merged);
    });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  if (rows === null) return <p className="sb-note">{t('common.loading')}</p>;
  if (rows.length === 0)
    return <p className="sb-note">{t('sessions.empty')}</p>;
  return (
    <div className="sb-all-list">
      {rows.map((s) => (
        <button
          key={`${s.profile}:${s.id}`}
          type="button"
          className="sb-row sb-recent"
          onClick={() => onOpen(s)}
        >
          <span className="sb-recent-title">{sessionTitle(s)}</span>
          {visibleSource(s) && <SourceIcon source={visibleSource(s)!} />}
          {unread.ids.has(s.id) && (
            <span className="unread-dot" role="img" aria-label={t('sessions.newReply')} />
          )}
          {s.lastActive != null && (
            <span className="sb-recent-bot">{relativeTime(s.lastActive)}</span>
          )}
          <span className="sb-recent-bot">
            {names[s.profile || "default"] ?? s.profile}
          </span>
        </button>
      ))}
    </div>
  );
}

/** All conversations: with a bot filter. "All bots" merges every bot's latest; one bot shows its full list (search, pin, folders, rename, delete). */
export function SessionsPage() {
  const { t } = useT();
  const nav = useNav();
  const host = usePaneHost();
  const pane = usePane();
  const paneStore = usePaneStore();
  const list = useBotList();
  const [filter, setFilter] = useState<string>(nav.bot || ALL);
  useEffect(() => setFilter(nav.bot || ALL), [nav.bot]);
  const profile = filter === ALL ? "default" : filter;
  const names = useMemo(() => {
    const m: Record<string, string> = { default: MAIN_BOT_NAME };
    for (const b of list.bots ?? [])
      m[b.name] = botLabel(b.name, b.displayName);
    return m;
  }, [list.bots]);
  const profiles = useMemo(
    () => [
      "default",
      ...(list.bots ?? []).map((b) => b.name).filter((n) => n !== "default"),
    ],
    [list.bots],
  );
  const label = filter === ALL ? t("pages.sessions.allBotsLower") : (names[profile] ?? profile);
  const active = pane.tabs.find((tab) => tab.id === pane.active);
  const activeSession =
    active?.kind === "chat" && active.sessionId ? active.sessionId : null;
  const { enabled: hasProjects } = useProjects();
  const ofBot = (projects?: RowFilter) => (
    <SessionList
      key={profile}
      profile={profile}
      projects={projects}
      selectedId={activeSession}
      organize
      onSelect={(id, p, row) =>
        host.open(
          {
            kind: "chat",
            sessionId: id,
            profile: p,
            title: sessionTitle(row),
          },
          { inPlace: true, sameAs: row.lineage },
        )
      }
      onNew={() =>
        host.open(
          { kind: "chat", sessionId: "", profile, title: t('sessions.new') },
          { inPlace: true },
        )
      }
      onRenamed={(row, title) => {
        const ids = new Set([row.id, ...(row.lineage ?? [])]);
        for (const tab of paneStore.getState().tabs)
          if (tab.kind === "chat" && ids.has(tab.sessionId))
            paneStore.retitle(tab.id, title);
      }}
      onDeleted={(row) => {
        const ids = new Set([row.id, ...(row.lineage ?? [])]);
        paneStore.closeWhere(
          (t) => t.kind === "chat" && ids.has(t.sessionId),
        );
      }}
    />
  );
  if (hasProjects)
    return (
      <ConversationsPage
        bots={profiles.map((p) => ({ id: p, label: names[p] ?? p }))}
        bot={filter === ALL ? "" : filter}
        onBot={(id) => setFilter(id || ALL)}
        isReady={list.bots !== null}
        ofBot={ofBot}
      />
    );
  return (
    <div className="sb-page">
      <h1 className="page-title">{t('pages.sessions.title', { label })}</h1>
      <label className="sb-filter">
        <span className="sb-note">{t('pages.sessions.botLabel')}</span>
        <select
          aria-label={t('pages.sessions.botFilter')}
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        >
          <option value={ALL}>{t('pages.tasks.allBots')}</option>
          {profiles.map((p) => (
            <option key={p} value={p}>
              {names[p] ?? p}
            </option>
          ))}
        </select>
      </label>
      {filter === ALL ? (
        list.bots === null ? null : (
          <AllBotsSessions
            profiles={profiles}
            names={names}
            onOpen={(s) =>
              host.open(
                {
                  kind: "chat",
                  sessionId: s.id,
                  profile: s.profile || "default",
                  title: sessionTitle(s),
                },
                { inPlace: true, sameAs: s.lineage },
              )
            }
          />
        )
      ) : (
        ofBot()
      )}
    </div>
  );
}

/** Usage: the token usage of the bots (the Bots page's Usage tab). */
export function UsagePage() {
  const { t } = useT();
  return (
    <div className="sb-page">
      <h1 className="page-title">{t('pages.usage.title')}</h1>
      <UsagePanel profile="default" />
    </div>
  );
}
