import { useCallback, useEffect, useMemo, useState } from 'react';
import { isTerminalStatus, type TaskStatus } from '@lds/shared';
import { api, type TaskListItem } from '@/lib/api';
import { useTaskStream } from '@/lib/use-task-stream';
import { usePolling } from '@/lib/use-polling';
import { Transcript, type LogLine } from '@/components/Transcript';
import { FollowUpForm } from '@/components/FollowUpForm';
import { Button, ErrorText, Muted, Row } from '@/components/ui';
import styles from './ProjectChat.module.css';

const toLogLine = (e: LogLine): LogLine => e;
const MAX_DECISION = 1500;

/** One conversation: the question's transcript, a follow-up box, and "Save as a decision". */
function Thread({ id, slug }: { id: string; slug: string }) {
  const [status, setStatus] = useState<TaskStatus>('queued');
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const refresh = useCallback(() => {
    api
      .getTask(id)
      .then((t) => setStatus(t.status))
      .catch(() => undefined);
  }, [id]);
  useEffect(() => {
    setDraft(null);
    setSaved(null);
    setError(null);
    refresh();
  }, [id, refresh]);
  usePolling(refresh, 4000, !isTerminalStatus(status));
  const { items: lines, activityAt } = useTaskStream<LogLine>(id, toLogLine, {
    onReconnect: refresh,
  });
  const terminal = isTerminalStatus(status);
  const lastReply = useMemo(() => {
    for (let i = lines.length - 1; i >= 0; i--)
      if (lines[i]!.kind === 'result' && lines[i]!.text.trim()) return lines[i]!.text.trim();
    return '';
  }, [lines]);

  const save = async () => {
    if (!draft?.trim()) return;
    setError(null);
    try {
      const r = await api.saveDecision({ project: slug, text: draft.trim(), taskId: id });
      setSaved(r.message);
      setDraft(null);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <div className={styles.pane}>
      <Transcript
        taskId={id}
        lines={lines}
        status={status}
        terminal={terminal}
        activityAt={activityAt}
      />
      <FollowUpForm
        taskId={id}
        terminal={terminal}
        onSend={async (prompt, attachments, references) => {
          await api.followUp(id, prompt, attachments, references);
          refresh();
        }}
      />
      {draft === null ? (
        <Row>
          <Button
            size="sm"
            disabled={!lastReply}
            onClick={() => setDraft(lastReply.slice(0, MAX_DECISION))}
            title="Write the latest answer into the project's memory (decisions) — agents read it in the next task"
          >
            Save as a decision
          </Button>
          {saved && <Muted>{saved}</Muted>}
        </Row>
      ) : (
        <div className={styles.decision}>
          <Muted>
            Edit what goes into the project's memory (decisions.md); agents of this project will
            read it.
          </Muted>
          <textarea
            className={styles.compose}
            value={draft}
            maxLength={MAX_DECISION}
            onChange={(e) => setDraft(e.target.value)}
          />
          <Row>
            <Button
              variant="primary"
              size="sm"
              disabled={!draft.trim()}
              onClick={() => void save()}
            >
              Save to memory
            </Button>
            <Button size="sm" onClick={() => setDraft(null)}>
              Cancel
            </Button>
          </Row>
        </div>
      )}
      {error && <ErrorText>{error}</ErrorText>}
    </div>
  );
}

/**
 * The project's chat: conversations are questions (task kind "ask") of the project — light runs, read-only tools, the project's
 * knowledge bases and memory. Each conversation keeps its history; a confirmed answer can be saved as a decision.
 */
export function ProjectChat({ slug }: { slug: string }) {
  const [threads, setThreads] = useState<TaskListItem[]>([]);
  const [active, setActive] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    api
      .listTasks({ project: slug, type: 'ask', pageSize: 50 })
      .then((p) => setThreads(p.items))
      .catch((e) => setError((e as Error).message));
  }, [slug]);
  useEffect(() => {
    setActive(null);
    load();
  }, [slug, load]);

  const start = async () => {
    if (!text.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const t = await api.createTask({ prompt: text.trim(), project: slug, kind: 'ask' });
      setText('');
      setActive(t.id);
      load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={styles.layout}>
      <div className={styles.threads}>
        <Button
          size="sm"
          variant={active === null ? 'primary' : undefined}
          onClick={() => setActive(null)}
        >
          + New chat
        </Button>
        {threads.map((t) => (
          <button
            key={t.id}
            className={styles.thread}
            aria-current={t.id === active}
            onClick={() => setActive(t.id)}
            title={t.title}
          >
            {t.title || t.id.slice(0, 8)}
          </button>
        ))}
        {threads.length === 0 && <Muted>No conversations yet.</Muted>}
      </div>
      {active ? (
        <Thread id={active} slug={slug} />
      ) : (
        <div className={styles.pane}>
          <Muted>
            Ask about this project. The answer uses the project's memory and knowledge bases (with
            the source named); nothing is changed and no task is started. Ask the agent to start a
            task when work is needed.
          </Muted>
          <textarea
            className={styles.compose}
            value={text}
            placeholder="Your question…"
            onChange={(e) => setText(e.target.value)}
          />
          <Row>
            <Button variant="primary" disabled={busy || !text.trim()} onClick={() => void start()}>
              {busy ? 'Sending…' : 'Ask'}
            </Button>
          </Row>
        </div>
      )}
      {error && <ErrorText>{error}</ErrorText>}
    </div>
  );
}
