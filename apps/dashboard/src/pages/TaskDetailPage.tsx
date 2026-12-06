import { TaskKbPicker } from '@/components/KbPicker';
import { StartHoldNotice } from '@/components/StartHoldNotice';
import { WaitingOnNotice } from '@/components/WaitingOnNotice';
import { usePolling } from '@/lib/use-polling';
import { useDetailsDismiss } from '@/lib/use-details-dismiss';
import { ApprovalModePicker } from '@/components/ApprovalModePicker';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { SERVER_EVENT, isTerminalStatus, type TaskStatus, type PendingFollowUp } from '@lds/shared';
import { api, type TaskDetail } from '@/lib/api';
import { getSocket } from '@/lib/socket';
import { useTaskStream, type StreamEntry } from '@/lib/use-task-stream';
import { useIsPhone } from '@/lib/use-media';
import { Tabs } from '@/components/ui/Tabs';
import { StatusBadge } from '@/components/StatusBadge';
import { ProjectBadge } from '@/components/ProjectBadge';
import { ApprovalCard } from '@/components/ApprovalCard';
import { Transcript, type LogLine } from '@/components/Transcript';
import { newPending, reconcilePending, visibleStarting, type PendingMessage } from '@/lib/pending-messages';
import { DiscussionModal } from '@/components/DiscussionModal';
import { DiscussionBar } from '@/components/DiscussionBar';
import { FollowUpForm } from '@/components/FollowUpForm';
import { TaskRelations } from '@/components/TaskRelations';
import { Attachments } from '@/components/Attachments';
import {
  AppHeader,
  BackLink,
  Card,
  SectionTitle,
  Row,
  Button,
  ButtonLink,
  Muted,
  ErrorText,
  Modal,
} from '@/components/ui';
import styles from './TaskDetailPage.module.css';

/** Keyed by the route id: parent → subtask navigation remounts the page, so no state (lines, form draft, staged files) leaks between tasks. */
const CONTINUE_PROMPT =
  'Continue the task from where you left off. Finish the remaining work, then report your status.';

/** The full-screen toggle in a conversation's bottom-right corner, like a video player's. */
function FullToggle({ full, onToggle }: { full: boolean; onToggle: () => void }) {
  return (
    <button
      type="button"
      className={styles.fullToggle}
      onClick={onToggle}
      title={full ? 'Exit full screen (Esc)' : 'Full screen'}
      aria-label={full ? 'Exit full screen' : 'Full screen'}
      aria-pressed={full}
    >
      <svg
        viewBox="0 0 24 24"
        width="18"
        height="18"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        {full ? (
          <path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5" />
        ) : (
          <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />
        )}
      </svg>
    </button>
  );
}

export function TaskDetailPage() {
  const { id = '' } = useParams<{ id: string }>();
  return <TaskDetailView key={id} id={id} />;
}

const toLogLine = (e: StreamEntry): LogLine => e;

function TaskDetailView({ id }: { id: string }) {
  // a search result opens the task at one of its messages (?ev=<the line's key>)
  const [urlParams, setUrlParams] = useSearchParams();
  const focusLine = urlParams.get('ev') ?? undefined;
  // once the message is shown the address drops `?ev=`: a reload (or going back to the chat) does not highlight it again
  const focusShown = () =>
    setUrlParams(
      (p) => {
        const n = new URLSearchParams(p);
        n.delete('ev');
        return n;
      },
      { replace: true },
    );
  const navigate = useNavigate();

  const [task, setTask] = useState<TaskDetail | null>(null);
  const [discussing, setDiscussing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [debug, setDebug] = useState(false);
  const [subdir, setSubdir] = useState('');
  // Bumped whenever a log line carries new attachments, so the gallery reloads
  // mid-run (agents share screenshots while the status stays 'running').
  const [assetTick, setAssetTick] = useState(0);
  // Does the agent's provider run through the LiteLLM gateway with a local model (Ollama)?
  const [localModel, setLocalModel] = useState(false);
  // Current task mirror, for WS handlers to read without a stale closure.
  const taskRef = useRef<TaskDetail | null>(null);

  const agentName = task?.agentName ?? null;
  useEffect(() => {
    let active = true;
    Promise.all([api.listAgents(), api.listProviders()])
      .then(([agents, providers]) => {
        const prov = agents.find((a) => a.name === agentName)?.provider;
        const kind = providers.find((p) => p.name === prov)?.kind;
        if (active) setLocalModel(kind === 'ollama');
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [agentName]);

  const refreshTask = useCallback(() => {
    api
      .getTask(id)
      .then(setTask)
      .catch((e) => setError((e as Error).message));
  }, [id]);

  // A queued task may be held back by the server (busy machine / its turn): look again every few seconds so the notice appears and goes.
  usePolling(refreshTask, 6000, task?.status === 'queued');
  // The conversation can take the whole screen (desktop); Esc brings the page back, and the page behind does not scroll meanwhile.
  const [fullChat, setFullChat] = useState(false);
  useEffect(() => {
    if (!fullChat) return;
    const onKey = (e: KeyboardEvent) => {
      // an open dialog (the picture viewer, a modal) takes the Escape first; the conversation leaves full screen only when none is open
      if (
        e.key === 'Escape' &&
        !e.defaultPrevented &&
        !document.querySelector('[aria-modal="true"]')
      )
        setFullChat(false);
    };
    document.addEventListener('keydown', onKey);
    document.documentElement.dataset.pinned = '1';
    return () => {
      document.removeEventListener('keydown', onKey);
      delete document.documentElement.dataset.pinned;
    };
  }, [fullChat]);
  // the phone's task menu closes on a press outside it, on Escape and after an action in it
  const menuRef = useDetailsDismiss();

  // History + live lines (merged by key, refetched after a reconnect).
  const { items: lines, activityAt } = useTaskStream<LogLine>(id, toLogLine, {
    // A tool shared an image (screenshot, etc.) → refresh the gallery live.
    onLive: (e) => {
      if (e.attachments?.length) setAssetTick((n) => n + 1);
    },
    onReconnect: refreshTask,
  });

  useEffect(() => {
    taskRef.current = task;
  }, [task]);

  useEffect(() => {
    // Ignore late responses after unmount or an id change, so a stale fetch
    // can't overwrite the new task's state.
    let active = true;
    api
      .getTask(id)
      .then((t) => active && setTask(t))
      .catch((e) => active && setError((e as Error).message));
    api
      .getSettings()
      .then((cfg) => {
        if (!active) return;
        setDebug(cfg.debugMode);
        setSubdir(cfg.workspaceSubdir ?? '');
      })
      .catch(() => undefined);
    const socket = getSocket();

    const onStatus = (e: { taskId: string; status: TaskStatus }) => {
      if (e.taskId === id) {
        setTask((prev) => (prev ? { ...prev, status: e.status } : prev));
        refreshTask();
        return;
      }
      // A related task changed. `taskStatus` also fans out on the global room,
      // so ignore anything that isn't a subtask/parent we're showing.
      const cur = taskRef.current;
      if (!cur) return;
      const inSubs = cur.subtasks?.some((s) => s.id === e.taskId) ?? false;
      const isParent = cur.parent?.id === e.taskId;
      if (!inSubs && !isParent) return;
      // Patch the badge immediately for snappy feedback…
      setTask((prev) =>
        prev
          ? {
              ...prev,
              subtasks: prev.subtasks?.map((s) =>
                s.id === e.taskId ? { ...s, status: e.status } : s,
              ),
              parent: isParent && prev.parent ? { ...prev.parent, status: e.status } : prev.parent,
            }
          : prev,
      );
      // …then, once it settles, refetch so its summary/PR fields catch up too.
      if (isTerminalStatus(e.status)) refreshTask();
    };
    const onApproval = () => refreshTask();

    socket.on(SERVER_EVENT.taskStatus, onStatus);
    socket.on(SERVER_EVENT.approvalCreated, onApproval);
    socket.on(SERVER_EVENT.approvalResolved, onApproval);
    // events are lost while the connection is: re-read the task (and its approvals) when it comes back
    socket.on('connect', onApproval);

    return () => {
      active = false;
      socket.off(SERVER_EVENT.taskStatus, onStatus);
      socket.off(SERVER_EVENT.approvalCreated, onApproval);
      socket.off(SERVER_EVENT.approvalResolved, onApproval);
      socket.off('connect', onApproval);
    };
  }, [id, refreshTask]);

  const cancel = async () => {
    setBusy(true);
    try {
      await api.cancelTask(id);
      refreshTask();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  // A lead with unfinished subtasks: ask what to do with them (accepting the lead does not accept them).
  const openSubtasks = (task?.subtasks ?? []).filter(
    (s) => !['done', 'cancelled', 'failed'].includes(s.status),
  );
  const [askDone, setAskDone] = useState(false);
  const markDone = async (cancelOpen = false) => {
    setAskDone(false);
    setBusy(true);
    try {
      await api.markTaskDone(id, cancelOpen);
      refreshTask();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!window.confirm('Delete this task and its branch/worktree?')) return;
    setBusy(true);
    try {
      await api.deleteTask(id);
      navigate('/');
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };

  // A follow-up is shown in the conversation AT ONCE ("sending…"), not when the agent run starts and the server echoes it.
  const [pending, setPending] = useState<PendingMessage[]>([]);
  // messages waiting on the server (sent before a refresh, or from a channel / another tab) — shown in the conversation as well as in the composer
  const [queued, setQueued] = useState<PendingFollowUp[]>([]);
  const sendFollowUp = async (prompt: string, attachments: string[], references: string[]) => {
    const mine = prompt.trim() ? newPending(prompt) : null;
    if (mine) setPending((p) => [...p, mine]);
    try {
      await api.followUp(id, prompt, attachments, references);
    } catch (e) {
      if (mine) setPending((p) => p.filter((x) => x.id !== mine.id));
      throw e;
    }
    refreshTask();
    // The server has the message now: it is in its queue, starting, or in the conversation — shown from there. The local "sending…" copy has done its job
    // (kept, it would come back as "sending…" if the person took the message out of the queue).
    if (mine) {
      const drop = () => setPending((p) => p.filter((x) => x.id !== mine.id));
      void api
        .listPendingFollowUps(id)
        .then((q) => {
          setQueued(q);
          drop();
        })
        .catch(() => void window.setTimeout(drop, 5000)); // the queue could not be read: the local copy stays a few seconds (the live queue event may still bring it)
    }
  };

  const resumable = ['blocked', 'stalled', 'failed'].includes(task?.status ?? '');
  const promote = async () => {
    if (
      !window.confirm(
        'Move this subtask out of its lead to the top level? It keeps its history and project, gets its own subtasks and review, and links back to the lead.',
      )
    )
      return;
    setBusy(true);
    try {
      await api.promoteTask(id);
      refreshTask();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const continueTask = async () => {
    setBusy(true);
    try {
      await sendFollowUp(CONTINUE_PROMPT, [], []);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const doneModal = askDone && (
    <Modal title="Unfinished subtasks" onClose={() => setAskDone(false)}>
      <p>
        {openSubtasks.length} subtask{openSubtasks.length === 1 ? ' is' : 's are'} still open.
        Accepting this task does not accept them.
      </p>
      <ul style={{ margin: '8px 0 12px 18px' }}>
        {openSubtasks.map((s) => (
          <li key={s.id}>
            {s.title} <Muted>({s.status})</Muted>
          </li>
        ))}
      </ul>
      <Row>
        <Button variant="primary" onClick={() => markDone(true)}>
          Cancel them and mark done
        </Button>
        <Button onClick={() => markDone(false)}>Mark done, leave them</Button>
        <Button onClick={() => setAskDone(false)}>Back</Button>
      </Row>
    </Modal>
  );

  const phone = useIsPhone();
  const [tab, setTab] = useState<'chat' | 'files' | 'tasks'>('chat');
  const relatedCount = (task?.subtasks?.length ?? 0) + (task?.linksOut?.length ?? 0);
  // The agent's latest final answer (read aloud in voice-only mode; a new id = a new answer).
  const lastReply = useMemo(() => {
    for (let i = lines.length - 1; i >= 0; i--) {
      const l = lines[i]!;
      if (l.kind === 'result' && l.text.trim()) return { id: l.id, text: l.text };
    }
    return null;
  }, [lines]);
  const pendingApprovals = task?.approvals.filter((a) => a.status === 'pending') ?? [];
  const terminal = task ? isTerminalStatus(task.status) : false;
  // Hide verbose intermediate 'assistant' lines unless debug mode is on
  // (the final answer is already shown once as 'result').
  const promptText = task?.prompt;
  const promptTs = task?.createdAt;
  const echoedPrompts = useMemo(
    () => lines.filter((l) => l.kind === 'prompt').map((l) => l.text),
    [lines],
  );
  useEffect(() => {
    setPending((p) => {
      const next = reconcilePending(p, echoedPrompts);
      return next.length === p.length ? p : next;
    });
  }, [echoedPrompts]);
  const visibleLines = useMemo(() => {
    const real = debug
      ? lines
      : lines.filter((l) => l.kind !== 'assistant' || Boolean(l.attachments?.length));
    const shownQueue = visibleStarting(queued, task?.status, lines.filter((l) => l.kind === 'prompt').slice(-5).map((l) => l.text));
    const queuedTexts = shownQueue.map((q) => q.text.replace(/\s+/g, ' ').trim());
    // a local "sending…" message that is already in the server queue is the same message
    const localOnly = pending.filter((p) => {
      const i = queuedTexts.indexOf(p.text.replace(/\s+/g, ' ').trim());
      if (i >= 0) queuedTexts.splice(i, 1);
      return i < 0;
    });
    const vis = [
      ...real,
      ...shownQueue.map((q) => ({
        id: `queued-${q.id}`,
        kind: 'prompt',
        text: q.text,
        ts: q.createdAt,
      })),
      ...localOnly.map((p) => ({
        id: p.id,
        kind: 'prompt',
        text: p.text,
        ts: new Date(p.at).toISOString(),
      })),
    ];
    // Until the run emits the opening `prompt` event, seed the request from the
    // task so the conversation always shows what was asked.
    if (promptText !== undefined && !real.some((l) => l.kind === 'prompt')) {
      return [{ id: 'seed-prompt', kind: 'prompt', text: promptText, ts: promptTs }, ...vis];
    }
    return vis;
  }, [lines, debug, promptText, promptTs, pending, queued, task?.status]);

  // Phone: an app-like shell. Header + tabs on top, the conversation fills what is left, the message box is pinned to the bottom.
  useEffect(() => {
    if (!phone || !task) return;
    document.documentElement.dataset.pinned = '1';
    return () => {
      delete document.documentElement.dataset.pinned;
    };
  }, [phone, !!task]);

  const phoneFull = phone && fullChat && tab === 'chat';
  if (phone && task) {
    return (
      <div className={`${styles.shell} ${phoneFull ? styles.shellFull : ''}`}>
        <div className={styles.shellHead}>
          <BackLink href="/">←</BackLink>
          <span className={styles.shellTitle} title={task.title}>
            {task.title}
          </span>
          <StatusBadge status={task.status} />
          <details ref={menuRef} className={styles.menu}>
            <summary aria-label="Task menu">⋯</summary>
            <div className={styles.menuBody}>
              <Muted>
                {task.agentName ?? 'default agent'} · {task.branch ?? 'no branch yet'} ·{' '}
                {task.sessions.length} session
                {task.sessions.length === 1 ? '' : 's'}
              </Muted>
              {task.worktreePath && (
                <Muted>
                  📁 <code>{subdir ? `${task.worktreePath}/${subdir}` : task.worktreePath}</code>
                </Muted>
              )}
              {task.prUrl && (
                <ButtonLink href={task.prUrl} target="_blank" rel="noreferrer">
                  Pull Request ↗
                </ButtonLink>
              )}
              {!task.prUrl && task.pushedTo && (
                <ButtonLink href={task.pushedTo} target="_blank" rel="noreferrer">
                  Pushed ↗
                </ButtonLink>
              )}
              <ApprovalModePicker scope={{ task: id }} />
              <TaskKbPicker taskId={id} />
              {resumable && (
                <Button onClick={continueTask} disabled={busy}>
                  ▶ Continue
                </Button>
              )}
              {['review', 'blocked', 'stalled', 'failed'].includes(task.status) && (
                <Button onClick={() => (openSubtasks.length ? setAskDone(true) : markDone())}>
                  ✅ Mark as done
                </Button>
              )}
              {task.parentId && terminal && (
                <Button onClick={promote} disabled={busy}>
                  ⬆ To top level
                </Button>
              )}
              {terminal && <Button onClick={() => setDiscussing(true)}>💬 Discuss</Button>}
              {!terminal && (
                <Button variant="red" onClick={cancel} disabled={busy}>
                  Cancel task
                </Button>
              )}
              <Button variant="red" onClick={remove} disabled={busy}>
                Delete task
              </Button>
            </div>
          </details>
        </div>

        {error && <ErrorText>{error}</ErrorText>}

        {pendingApprovals.length > 0 && (
          <div className={styles.shellApprovals}>
            <SectionTitle>Pending approvals ({pendingApprovals.length})</SectionTitle>
            {pendingApprovals.map((a) => (
              <ApprovalCard key={a.id} approval={a} />
            ))}
          </div>
        )}

        <div className={styles.shellTabs}>
          <Tabs
            tabs={[
              { id: 'chat', label: 'Chat' },
              { id: 'files', label: 'Files' },
              { id: 'tasks', label: `Tasks${relatedCount ? ` (${relatedCount})` : ''}` },
            ]}
            active={tab}
            onChange={setTab}
          />
        </div>

        <div
          className={tab === 'chat' ? `${styles.paneChat} ${styles.chatBox}` : styles.paneScroll}
        >
          {tab === 'chat' && <><StartHoldNotice hold={task.hold} queued={task.status === 'queued'} /><WaitingOnNotice waitingOn={task.waitingOn} /></>}
          {tab === 'chat' && <DiscussionBar taskId={id} running={!terminal} />}
          {tab === 'chat' && (
            <Transcript
              taskId={id}
              lines={visibleLines}
              status={task.status}
              terminal={terminal}
              activityAt={activityAt}
              localModel={localModel}
              fill
              focusLine={focusLine}
              onFocusShown={focusShown}
              onAsk={(p, a) => sendFollowUp(p, a, [])}
            />
          )}
          {tab === 'chat' && (
            <FullToggle full={phoneFull} onToggle={() => setFullChat((v) => !v)} />
          )}
          {tab === 'files' && (
            <Attachments
              taskId={id}
              reloadSignal={`${task.status}:${assetTick}`}
              onAsk={(p, a) => sendFollowUp(p, a, [])}
            />
          )}
          {tab === 'tasks' && <TaskRelations task={task} onChange={refreshTask} />}
        </div>

        {tab === 'chat' && (
          <FollowUpForm
            key={id}
            taskId={id}
            terminal={terminal}
            onSend={sendFollowUp}
            onQueue={setQueued}
            lastReply={lastReply}
            compact
          />
        )}
        {/* the phone layout returns early: the discussion window has to be here as well */}
        {doneModal}
        {discussing && (
          <DiscussionModal
            taskId={id}
            initialTopic={task.prompt}
            onClose={() => setDiscussing(false)}
            onStarted={() => refreshTask()}
          />
        )}
      </div>
    );
  }

  return (
    <>
      <BackLink href="/">← all tasks</BackLink>

      {error && (
        <Card>
          <ErrorText>{error}</ErrorText>
        </Card>
      )}

      {task && (
        <>
          <AppHeader
            clampTitle
            title={task.title}
            actions={
              <Row>
                <StatusBadge status={task.status} />
                <ProjectBadge project={task.project} link />
                <ApprovalModePicker scope={{ task: id }} compact />
                {task.prUrl && (
                  <ButtonLink href={task.prUrl} target="_blank" rel="noreferrer">
                    Pull Request ↗
                  </ButtonLink>
                )}
                {!task.prUrl && task.pushedTo && (
                  <ButtonLink href={task.pushedTo} target="_blank" rel="noreferrer">
                    Pushed ↗
                  </ButtonLink>
                )}
                {resumable && (
                  <Button
                    variant="primary"
                    onClick={continueTask}
                    disabled={busy}
                    title="Resume the same session: the agent picks up where it stopped"
                  >
                    ▶ Continue
                  </Button>
                )}
                {['review', 'blocked', 'stalled', 'failed'].includes(task.status) && (
                  <Button
                    variant={task.status === 'review' ? 'primary' : undefined}
                    onClick={() => (openSubtasks.length ? setAskDone(true) : markDone())}
                    disabled={busy}
                    title="Accept the result — the task becomes “done”"
                  >
                    ✅ Mark as done
                  </Button>
                )}
                {task.parentId && terminal && (
                  <Button
                    onClick={promote}
                    disabled={busy}
                    title="Move this subtask out of its lead: it becomes a top-level task of the same project"
                  >
                    ⬆ To top level
                  </Button>
                )}
                {terminal && (
                  <Button
                    onClick={() => setDiscussing(true)}
                    title="Let several agents discuss in this chat"
                  >
                    💬 Discuss
                  </Button>
                )}
                {!terminal && (
                  <Button variant="red" onClick={cancel} disabled={busy}>
                    Cancel
                  </Button>
                )}
                <Button variant="red" onClick={remove} disabled={busy} title="Delete task">
                  Delete
                </Button>
              </Row>
            }
          />

          <Muted className={styles.meta}>
            {task.agentName ?? 'default agent'} · {task.branch ?? 'no branch yet'} ·{' '}
            {task.sessions.length} session{task.sessions.length === 1 ? '' : 's'}
          </Muted>
          {task.worktreePath && (
            <Muted className={styles.meta}>
              📁 <code>{subdir ? `${task.worktreePath}/${subdir}` : task.worktreePath}</code>
            </Muted>
          )}

          {pendingApprovals.length > 0 && (
            <Card>
              <SectionTitle>Pending approvals ({pendingApprovals.length})</SectionTitle>
              {pendingApprovals.map((a) => (
                <ApprovalCard key={a.id} approval={a} />
              ))}
            </Card>
          )}

          {/* One tree whether or not it is full screen, so a half-typed message and the scroll position survive the switch. */}
          <div
            className={fullChat ? styles.fullChat : undefined}
            role={fullChat ? 'dialog' : undefined}
            aria-label={fullChat ? 'Conversation, full screen' : undefined}
          >
            <Card className={fullChat ? styles.fullCard : undefined}>
              <Row spaceBetween>
                <SectionTitle>{fullChat ? task.title : 'Conversation'}</SectionTitle>
                <Row>{fullChat && <StatusBadge status={task.status} />}</Row>
              </Row>
              <><StartHoldNotice hold={task.hold} queued={task.status === 'queued'} /><WaitingOnNotice waitingOn={task.waitingOn} /></>
              <DiscussionBar taskId={id} running={!terminal} />
              <div className={`${styles.chatBox} ${fullChat ? styles.chatBoxFull : ''}`}>
                <Transcript
                  taskId={id}
                  lines={visibleLines}
                  status={task.status}
                  terminal={terminal}
                  activityAt={activityAt}
                  localModel={localModel}
                  fill={fullChat}
                  focusLine={focusLine}
              onFocusShown={focusShown}
                  onAsk={(p, a) => sendFollowUp(p, a, [])}
                />
                <FullToggle full={fullChat} onToggle={() => setFullChat((v) => !v)} />
              </div>
            </Card>
            <FollowUpForm
              key={id}
              taskId={id}
              terminal={terminal}
              onSend={sendFollowUp}
              onQueue={setQueued}
              lastReply={lastReply}
              compact={fullChat}
            />
          </div>

          <Attachments
            taskId={id}
            reloadSignal={`${task.status}:${assetTick}`}
            onAsk={(p, a) => sendFollowUp(p, a, [])}
          />
          <TaskRelations task={task} onChange={refreshTask} />
        </>
      )}
      {doneModal}
      {discussing && (
        <DiscussionModal
          taskId={id}
          initialTopic={task?.prompt}
          onClose={() => setDiscussing(false)}
          onStarted={() => refreshTask()}
        />
      )}
    </>
  );
}
