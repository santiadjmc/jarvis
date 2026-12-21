import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { SessionSummary } from "@shared/protocol";
import { Button, Dialog, Icon, Spinner } from "@/components/ui";
import { relativeTime } from "@/lib/format";
import { withShortcut } from "@/lib/shortcuts";
import {
  useChat,
  useChatStore,
  useConnection,
  useProactive,
  useSessions,
  useSessionsStore,
  useUi,
  useUiStore,
} from "@/state/context";
import { PROACTIVE_SESSION_ID, pinProactive } from "@/state/sessionsStore";

const SEARCH_DELAY_MS = 250;

interface RowProps {
  session: SessionSummary;
  active: boolean;
  unread: number;
  busy: "renaming" | "deleting" | undefined;
  now: number;
  onOpen(): void;
  onRename(title: string): void;
  onDelete(): void;
}

function SessionRow({ session, active, unread, busy, now, onOpen, onRename, onDelete }: RowProps) {
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(session.title);
  const field = useRef<HTMLInputElement>(null);
  const proactive = session.sessionId === PROACTIVE_SESSION_ID;

  useEffect(() => {
    if (editing) field.current?.select();
  }, [editing]);

  const commit = () => {
    const next = title.trim();
    setEditing(false);
    if (next !== "" && next !== session.title) onRename(next);
    else setTitle(session.title);
  };

  const onKey = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter") {
      event.preventDefault();
      commit();
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setTitle(session.title);
      setEditing(false);
    }
  };

  return (
    <li className={active ? "session session--active" : "session"} data-testid="session-row">
      {editing ? (
        <div className="session__main session__main--edit">
          <input
            ref={field}
            className="session__input"
            value={title}
            maxLength={120}
            aria-label="Chat name"
            onChange={(event) => setTitle(event.target.value)}
            onKeyDown={onKey}
            onBlur={commit}
          />
        </div>
      ) : (
        <button
          type="button"
          className="session__main"
          aria-current={active ? "true" : undefined}
          onClick={onOpen}
          onDoubleClick={() => {
            setTitle(session.title);
            setEditing(true);
          }}
        >
          <span className={proactive ? "session__icon session__icon--jarvis" : "session__icon"}>
            <Icon name={proactive ? "sparkles" : "chat"} size={15} />
          </span>
          <span className="session__text">
            <span className="session__title">{session.title}</span>
            {session.preview ? <span className="session__preview">{session.preview}</span> : null}
          </span>
          <span className="session__side">
            {unread > 0 ? (
              <span className="badge" aria-label={`${unread} unread`}>
                {unread}
              </span>
            ) : (
              <span className="session__time">{relativeTime(session.updatedAt, now)}</span>
            )}
          </span>
        </button>
      )}
      {!editing ? (
        <span className="session__actions">
          {busy ? (
            <Spinner size={13} />
          ) : (
            <>
              <button
                type="button"
                className="session__action"
                aria-label={`Rename ${session.title}`}
                title="Rename"
                onClick={() => {
                  setTitle(session.title);
                  setEditing(true);
                }}
              >
                <Icon name="edit" size={13} />
              </button>
              <button
                type="button"
                className="session__action session__action--danger"
                aria-label={`Delete ${session.title}`}
                title="Delete"
                onClick={onDelete}
              >
                <Icon name="trash" size={13} />
              </button>
            </>
          )}
        </span>
      ) : null}
    </li>
  );
}

export function SessionsPanel() {
  const sessions = useSessionsStore();
  const chat = useChatStore();
  const ui = useUiStore();
  const platform = useConnection((state) => state.platform);
  const stored = useSessions((state) => state.items);
  const items = useMemo(() => pinProactive(stored), [stored]);
  const loading = useSessions((state) => state.loading);
  const loadingMore = useSessions((state) => state.loadingMore);
  const loaded = useSessions((state) => state.loaded);
  const error = useSessions((state) => state.error);
  const hasMore = useSessions((state) => state.nextCursor !== null);
  const busy = useSessions((state) => state.busy);
  const query = useSessions((state) => state.query);
  const activeId = useChat((state) => state.activeId);
  const unread = useProactive((state) => state.unread.length);
  const searchFocus = useUi((state) => state.searchFocus);
  const pendingDelete = useUi((state) => state.pendingDelete);
  const [text, setText] = useState(query);
  const [now, setNow] = useState(() => Date.now());
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const sentinel = useRef<HTMLLIElement>(null);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    if (searchFocus > 0) {
      search.current?.focus();
      search.current?.select();
    }
  }, [searchFocus]);

  useEffect(() => {
    if (text === sessions.getState().query) return;
    const timer = setTimeout(() => {
      void sessions.getState().setQuery(text);
    }, SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [text, sessions]);

  useEffect(() => {
    const target = sentinel.current;
    const root = list.current;
    if (!target || !root || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) void sessions.getState().loadMore();
      },
      { root, rootMargin: "120px" },
    );
    observer.observe(target);
    return () => observer.disconnect();
  }, [sessions, hasMore, items.length]);

  const doomed = items.find((item) => item.sessionId === pendingDelete);

  const confirmDelete = async () => {
    const id = pendingDelete;
    ui.getState().clearDelete();
    if (!id) return;
    const known = items.some((item) => item.sessionId === id);
    if (known) {
      const ok = await sessions.getState().remove(id);
      if (!ok) {
        ui.getState().pushToast({ tone: "danger", title: "Could not delete the chat" });
        return;
      }
    }
    chat.getState().forgetSession(id);
  };

  return (
    <aside className="history" aria-label="Chats">
      <div className="history__top">
        <Button
          variant="primary"
          size="sm"
          className="history__new"
          icon={<Icon name="newChat" size={15} />}
          title={withShortcut("Start a new chat", "newChat", platform)}
          onClick={() => {
            chat.getState().newChat();
            ui.getState().focusComposer();
          }}
        >
          New chat
        </Button>
        <div className="search">
          <Icon name="search" size={14} />
          <input
            ref={search}
            className="search__input"
            type="search"
            value={text}
            placeholder="Search chats"
            aria-label="Search chats"
            title={withShortcut("Search chats", "search", platform)}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && text !== "") {
                event.preventDefault();
                event.stopPropagation();
                setText("");
              }
            }}
          />
        </div>
      </div>
      <div className="history__list" ref={list}>
        {error ? (
          <p className="history__note" role="alert">
            {error}
            <button
              type="button"
              className="link-button"
              onClick={() => void sessions.getState().reload()}
            >
              Try again
            </button>
          </p>
        ) : null}
        {!loaded || (loading && items.length === 0) ? (
          <div className="history__loading">
            <Spinner size={16} />
          </div>
        ) : items.length === 0 && !error ? (
          <p className="history__note">
            {query.trim() ? "No chats match that search." : "Your chats will show up here."}
          </p>
        ) : (
          <ul>
            {items.map((session) => (
              <SessionRow
                key={session.sessionId}
                session={session}
                active={session.sessionId === activeId}
                unread={session.sessionId === PROACTIVE_SESSION_ID ? unread : 0}
                busy={busy[session.sessionId]}
                now={now}
                onOpen={() => {
                  void chat.getState().openSession(session.sessionId);
                  ui.getState().focusComposer();
                }}
                onRename={(title) => {
                  void sessions
                    .getState()
                    .rename(session.sessionId, title)
                    .then((ok) => {
                      if (!ok)
                        ui.getState().pushToast({
                          tone: "danger",
                          title: "Could not rename the chat",
                        });
                    });
                }}
                onDelete={() => ui.getState().askDelete(session.sessionId)}
              />
            ))}
            {hasMore ? (
              <li ref={sentinel} className="history__more">
                {loadingMore ? <Spinner size={14} /> : null}
              </li>
            ) : null}
          </ul>
        )}
      </div>
      <Dialog
        open={pendingDelete !== null}
        title="Delete this chat?"
        onClose={() => ui.getState().clearDelete()}
        footer={
          <>
            <Button variant="secondary" onClick={() => ui.getState().clearDelete()}>
              Keep it
            </Button>
            <Button variant="danger" onClick={() => void confirmDelete()}>
              Delete
            </Button>
          </>
        }
      >
        <p>
          {doomed ? <strong>{doomed.title}</strong> : "This chat"} and all of its messages will be
          removed from the server. This cannot be undone.
        </p>
      </Dialog>
    </aside>
  );
}
