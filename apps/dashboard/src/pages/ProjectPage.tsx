import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import type { Project } from '@lds/shared';
import { api, type ProjectLibraryCounts } from '@/lib/api';
import { libraryLine, scopedHref } from '@/lib/scope';
import { ISOLATION_HELP, apiMessage, relativeTime, repoLine } from '@/lib/projects';
import { AppHeader, BackLink, Card, ErrorText, Muted, SectionTitle, Tabs } from '@/components/ui';
import { ProjectChat } from '@/components/projects/ProjectChat';
import { RepositoryCard } from '@/components/projects/RepositoryCard';
import { ProjectSettingsCard } from '@/components/projects/ProjectSettingsCard';
import shared from '@/components/projects/projects.module.css';
import styles from './ProjectPage.module.css';

/** One project: overview, repository (address, access, test, sync) and settings. */
export function ProjectPage() {
  const { slug = '' } = useParams();
  const navigate = useNavigate();
  const [project, setProject] = useState<(Project & { counts: ProjectLibraryCounts }) | null>(null);
  const [defaultIsolation, setDefaultIsolation] = useState<'shared' | 'worktree'>('shared');
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<'overview' | 'chat'>('overview');

  const load = useCallback(() => {
    api
      .getProject(slug)
      .then((p) => {
        setProject(p);
        setError(null);
      })
      .catch((e) => setError(apiMessage(e)));
  }, [slug]);
  useEffect(() => {
    setProject(null);
    load();
    api
      .listProjects()
      .then((l) => setDefaultIsolation(l.find((p) => p.isDefault)?.effectiveIsolation ?? 'shared'))
      .catch(() => undefined);
  }, [load]);

  return (
    <>
      <BackLink href="/projects">← all projects</BackLink>
      <AppHeader
        clampTitle
        title={project ? <span dir="auto">📁 {project.name}</span> : '📁 Project'}
        actions={
          <>
            {project && <span className={shared.chip}>{project.kind}</span>}
            {project?.archivedAt && (
              <span className={`${shared.chip} ${shared.chipAmber}`}>archived</span>
            )}
            <Link to="/settings">⚙ Settings</Link>
          </>
        }
      />
      {error && (
        <Card>
          <ErrorText>{error}</ErrorText>
        </Card>
      )}
      {!project ? (
        !error && (
          <Card>
            <div className={shared.skeleton}>
              <Muted>Loading…</Muted>
            </div>
          </Card>
        )
      ) : (
        <>
          <Tabs
            tabs={[
              { id: 'overview', label: 'Overview' },
              { id: 'chat', label: 'Chat' },
            ]}
            active={tab}
            onChange={setTab}
          />
          {tab === 'chat' && (
            <Card>
              <ProjectChat key={project.slug} slug={project.slug} />
            </Card>
          )}
          {tab === 'overview' && (
            <>
              <Card>
                <SectionTitle>Overview</SectionTitle>
                <dl className={styles.facts}>
                  <dt>Folder (slug)</dt>
                  <dd className={shared.mono}>{project.slug}</dd>
                  <dt>Tasks</dt>
                  <dd>
                    {project.counts.active} active · {project.counts.total} in total
                    {project.counts.total > 0 && (
                      <>
                        {' · '}
                        <Link to={`/?project=${encodeURIComponent(project.slug)}`}>
                          show them →
                        </Link>
                      </>
                    )}
                  </dd>
                  {libraryLine(project.counts) && (
                    <>
                      <dt>Library</dt>
                      <dd>
                        <Link to={scopedHref('/resources', project.slug)}>
                          Resources: {project.counts.resources ?? 0}
                        </Link>
                        {' · '}
                        <Link to={scopedHref('/knowledge', project.slug)}>
                          Knowledge bases: {project.counts.knowledge ?? 0}
                        </Link>
                        <Muted className={shared.note} style={{ margin: '2px 0 0' }}>
                          Its own — only agents working on this project see them.
                        </Muted>
                      </dd>
                    </>
                  )}
                  {project.kind === 'code' && (
                    <>
                      <dt>Mode</dt>
                      <dd>
                        {project.effectiveIsolation}
                        {project.isolation ? '' : ' (server default)'}
                        <Muted className={shared.note} style={{ margin: '2px 0 0' }}>
                          {ISOLATION_HELP[project.effectiveIsolation]}
                        </Muted>
                      </dd>
                      <dt>Repository</dt>
                      <dd>{repoLine(project.repo.url) || <Muted>none — a local folder</Muted>}</dd>
                    </>
                  )}
                  <dt>Created</dt>
                  <dd>
                    {new Date(project.createdAt).toLocaleDateString()} · updated{' '}
                    {relativeTime(project.updatedAt)}
                  </dd>
                </dl>
              </Card>
              <RepositoryCard key={project.slug} project={project} onChanged={load} />
              <ProjectSettingsCard
                key={project.slug}
                project={project}
                defaultIsolation={defaultIsolation}
                onSaved={(p) =>
                  setProject((cur) => ({ ...p, counts: { ...(cur?.counts ?? {}), ...p.counts } }))
                }
                onDeleted={() => navigate('/projects')}
              />
            </>
          )}
        </>
      )}
    </>
  );
}
