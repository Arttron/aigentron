import { useEffect, useState } from 'react';
import { api, type KbInfo } from '@/lib/api';
import { CheckboxGroup, Muted } from '@/components/ui';

const KEY = 'lds.taskKnowledge';

/** The names remembered from the last task (a per-browser convenience; empty when the storage is unavailable). */
export function readKbPref(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? '[]') as unknown;
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return [];
  }
}
export function writeKbPref(names: string[]): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(names));
  } catch {
    /* storage may be blocked */
  }
}

/** Which knowledge bases a new task may search. Nothing is connected by default: a task (and its subtasks) sees only what is ticked here. */
export function KbPicker({ value, onChange }: { value: string[]; onChange: (names: string[]) => void }) {
  const [bases, setBases] = useState<KbInfo[] | null>(null);
  useEffect(() => {
    void api.listKb().then((b) => setBases(b.filter((k) => !k.archivedAt))).catch(() => setBases([]));
  }, []);
  if (!bases || bases.length === 0) return null;
  const names = bases.map((b) => b.name);
  return (
    <details open={value.length > 0}>
      <summary style={{ cursor: 'pointer', fontSize: 13 }}>📚 Knowledge bases{value.length ? ` (${value.length})` : ''}</summary>
      <Muted>Only the ticked bases are searchable by this task and its subtasks.</Muted>
      <CheckboxGroup options={names} selected={value.filter((n) => names.includes(n))} onChange={onChange} />
    </details>
  );
}

/** The bases of a task that already exists: a change is saved at once and used by its next run (a follow-up) and by new subtasks. */
export function TaskKbPicker({ taskId }: { taskId: string }) {
  const [value, setValue] = useState<string[] | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    void api.getTaskKnowledge(taskId).then((r) => setValue(r.knowledgeBases)).catch((e) => setError((e as Error).message));
  }, [taskId]);
  if (value === undefined) return error ? <Muted>{error}</Muted> : null;
  return (
    <div>
      <KbPicker
        value={value ?? []}
        onChange={(names) => {
          setValue(names);
          setError(null);
          void api.setTaskKnowledge(taskId, names).then((r) => setValue(r.knowledgeBases)).catch((e) => setError((e as Error).message));
        }}
      />
      {value === null && <Muted>None chosen — this task sees the global bases and its project’s.</Muted>}
      {error && <Muted>{error}</Muted>}
    </div>
  );
}
