import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Database, LogOut, Plus, Upload, Download, Users, Shield } from 'lucide-react';
import ChatInterface from './components/ChatInterface';
import SQLEditor from './components/SQLEditor';
import ResultsTable from './components/ResultsTable';
import { createProject, executeSql, inviteToProject, listProjects, login, quickTestProjectConnection, reconnectProject, register, sendChatMessage, type ProjectRecord } from './api';
import type { ChatMessage, QueryResult } from './types';
import askDbLogo from '../assets/askdb-logo.svg';

type AuthMode = 'login' | 'register';
type ProjectMode = 'existing' | 'supabase' | 'local';
type DbType = 'postgresql' | 'mysql' | 'sqlite';
type ProjectFlow = 'connect_existing' | 'create_new';

interface DatabaseConfig {
  type: DbType;
  host: string;
  port: number;
  database: string;
  username: string;
  password: string;
  ssl?: boolean;
}

interface UserAccount {
  id: string;
  email: string;
  full_name: string;
}

interface ProjectMember {
  email: string;
  role: 'owner' | 'editor' | 'viewer';
}

interface DatabaseProject {
  id: string;
  name: string;
  mode: ProjectMode;
  ownerEmail: string;
  members: ProjectMember[];
  dbConfig: DatabaseConfig;
  threadId: string;
  schema: string;
  messages: ChatMessage[];
  currentSQL: string;
  lastResult: QueryResult | null;
}

const AUTH_STORAGE_KEY = 'askdb_current_user';
const SELECTED_PROJECT_STORAGE_KEY = 'askdb_selected_project_id';

const initialAssistantMessage: ChatMessage = {
  id: 'welcome',
  type: 'assistant',
  content: 'Welcome! Ask me anything about this specific database project, and I will generate SQL for this database only.',
  timestamp: new Date().toISOString(),
};

const defaultConfigByMode: Record<ProjectMode, DatabaseConfig> = {
  existing: { type: 'postgresql', host: 'localhost', port: 5432, database: 'app_db', username: 'postgres', password: '', ssl: false },
  supabase: { type: 'postgresql', host: 'db.<project-ref>.supabase.co', port: 5432, database: 'postgres', username: 'postgres', password: '', ssl: true },
  local: { type: 'postgresql', host: '127.0.0.1', port: 5432, database: 'local_project_db', username: 'postgres', password: '', ssl: false },
};

const toDatabaseName = (projectName: string) => {
  const normalized = projectName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return normalized || 'new_project_db';
};

const buildCreateModeConfig = (mode: ProjectMode, type: DbType, projectName: string): DatabaseConfig => {
  const database = toDatabaseName(projectName);

  if (mode === 'supabase') {
    return {
      ...defaultConfigByMode.supabase,
      type: 'postgresql',
      database,
    };
  }

  if (type === 'mysql') {
    return {
      ...defaultConfigByMode.local,
      type: 'mysql',
      host: '127.0.0.1',
      port: 3306,
      username: 'root',
      database,
    };
  }

  return {
    ...defaultConfigByMode.local,
    type: 'postgresql',
    port: 5432,
    username: 'postgres',
    database,
  };
};

const fromApiProject = (project: ProjectRecord): DatabaseProject => ({
  id: project.id,
  name: project.name,
  mode: project.mode,
  ownerEmail: project.owner_email,
  members: project.members,
  threadId: project.thread_id,
  schema: project.schema,
  dbConfig: {
    type: project.credentials.engine === 'mysql' ? 'mysql' : 'postgresql',
    host: project.credentials.host,
    port: project.credentials.port,
    database: project.credentials.database,
    username: project.credentials.username,
    password: project.credentials.password,
  },
  messages: project.messages?.length
      ? project.messages.map((message) => ({
        id: message.id,
        type: message.role,
        content: message.content,
        sql: message.sql_query ?? undefined,
        timestamp: message.created_at,
      }))
      : [initialAssistantMessage, {
        id: `schema-${project.id}`,
        type: 'assistant',
        content: `Connected to project database.

Schema snapshot:
${project.schema}`,
        timestamp: new Date().toISOString(),
      }],
  currentSQL: project.current_sql ?? '-- SQL generated in this project will appear here',
  lastResult: (() => {
    const queryResults = project.last_result?.query_results;
    const firstRow = Array.isArray(queryResults) ? queryResults[0] : null;
    const columns = firstRow && typeof firstRow === 'object' && !Array.isArray(firstRow) ? Object.keys(firstRow) : [];
    const rows = columns.length && Array.isArray(queryResults)
        ? queryResults.map((row: Record<string, unknown>) => columns.map((col) => row[col]))
        : [];
    return columns.length ? { columns, rows, rowCount: rows.length, executionTime: 0 } : null;
  })(),
});

const SQL_QUERY_PATTERN = /^\s*(?:with|select|insert|update|delete|create|alter|drop|truncate|grant|revoke|begin|commit|rollback|explain|show|describe)\b/i;

const stripLeadingSqlComments = (query: string) => query
  .replace(/^\s*--.*$/gm, '')
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .trim();

const isLikelySqlQuery = (query: string) => {
  const cleaned = stripLeadingSqlComments(query);
  return SQL_QUERY_PATTERN.test(cleaned);
};

function App() {
  const [currentUser, setCurrentUser] = useState<UserAccount | null>(null);
  const [isRestoringSession, setIsRestoringSession] = useState(true);
  const [projects, setProjects] = useState<DatabaseProject[]>([]);
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);

  const [authMode, setAuthMode] = useState<AuthMode>('login');
  const [authName, setAuthName] = useState('');
  const [authEmail, setAuthEmail] = useState('');
  const [authPassword, setAuthPassword] = useState('');
  const [authError, setAuthError] = useState<string | null>(null);

  const [showNewProjectForm, setShowNewProjectForm] = useState(false);
  const [projectFlow, setProjectFlow] = useState<ProjectFlow>('connect_existing');
  const [newProjectName, setNewProjectName] = useState('');
  const [newProjectMode, setNewProjectMode] = useState<ProjectMode>('existing');
  const [newProjectConfig, setNewProjectConfig] = useState<DatabaseConfig>(defaultConfigByMode.existing);
  const [newProjectError, setNewProjectError] = useState<string | null>(null);
  const [isCreatingProject, setIsCreatingProject] = useState(false);
  const [isTestingConnection, setIsTestingConnection] = useState(false);
  const [connectionTestStatus, setConnectionTestStatus] = useState<'idle' | 'success' | 'error'>('idle');

  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteRole, setInviteRole] = useState<ProjectMember['role']>('viewer');
  const [workspaceError, setWorkspaceError] = useState<string | null>(null);
  const [isExecuting, setIsExecuting] = useState(false);
  const [isReconnectingProject, setIsReconnectingProject] = useState(false);

  const importRef = useRef<HTMLInputElement>(null);
  const rightPaneRef = useRef<HTMLDivElement>(null);
  const [sqlEditorHeight, setSqlEditorHeight] = useState(360);

  const MIN_SQL_EDITOR_HEIGHT = 180;
  const MAX_SQL_EDITOR_HEIGHT_OFFSET = 220;

  const resizeStateRef = useRef<{
    isDragging: boolean;
    startY: number;
    startHeight: number;
  }>({
    isDragging: false,
    startY: 0,
    startHeight: 360,
  });

  const selectedProject = useMemo(
    () => projects.find((p) => p.id === selectedProjectId) ?? null,
    [projects, selectedProjectId]
  );

  const saveProject = (projectId: string, updater: (old: DatabaseProject) => DatabaseProject) => {
    setProjects((prev) => prev.map((project) => (project.id === projectId ? updater(project) : project)));
  };
  const stopVerticalResize = useCallback(() => {
    resizeStateRef.current.isDragging = false;
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
  }, []);

  const handleVerticalResize = useCallback((event: MouseEvent) => {
    if (!resizeStateRef.current.isDragging || !rightPaneRef.current) return;

    const containerHeight = rightPaneRef.current.clientHeight;
    const deltaY = event.clientY - resizeStateRef.current.startY;

    const minHeight = MIN_SQL_EDITOR_HEIGHT;
    const maxHeight = Math.max(minHeight, containerHeight - MAX_SQL_EDITOR_HEIGHT_OFFSET);

    const nextHeight = Math.min(
        Math.max(resizeStateRef.current.startHeight + deltaY, minHeight),
        maxHeight
    );

    setSqlEditorHeight(nextHeight);
  }, []);

  const startVerticalResize = (event: React.MouseEvent<HTMLDivElement>) => {
    if (!rightPaneRef.current) return;

    resizeStateRef.current = {
      isDragging: true,
      startY: event.clientY,
      startHeight: sqlEditorHeight,
    };

    document.body.style.cursor = 'row-resize';
    document.body.style.userSelect = 'none';
  };

  const loadUserProjects = async (email: string) => {
    const apiProjects = await listProjects(email);
    const hydrated = apiProjects.map(fromApiProject);

    setProjects(hydrated);

    const savedProjectId = localStorage.getItem(SELECTED_PROJECT_STORAGE_KEY);
    const nextSelectedId =
        savedProjectId && hydrated.some((p) => p.id === savedProjectId)
            ? savedProjectId
            : hydrated[0]?.id ?? null;

    setSelectedProjectId(nextSelectedId);
  };
  useEffect(() => {
    if (selectedProjectId) {
      localStorage.setItem(SELECTED_PROJECT_STORAGE_KEY, selectedProjectId);
    } else {
      localStorage.removeItem(SELECTED_PROJECT_STORAGE_KEY);
    }
  }, [selectedProjectId]);

  useEffect(() => {
    const restoreSession = async () => {
      const raw = localStorage.getItem(AUTH_STORAGE_KEY);
      if (!raw) {
        setIsRestoringSession(false);
        return;
      }

      let parsed: UserAccount;

      try {
        parsed = JSON.parse(raw) as UserAccount;
        if (!parsed?.id || !parsed?.email || !parsed?.full_name) {
          throw new Error('Invalid auth payload');
        }
      } catch {
        localStorage.removeItem(AUTH_STORAGE_KEY);
        setCurrentUser(null);
        setIsRestoringSession(false);
        return;
      }

      setCurrentUser(parsed);

      try {
        await loadUserProjects(parsed.email);
      } catch (e) {
        console.error('Failed to restore projects', e);
        setWorkspaceError('Signed in, but failed to load projects. Please retry.');
      } finally {
        setIsRestoringSession(false);
      }
    };

    void restoreSession();
  }, []);

  useEffect(() => {
    if (currentUser) {
      localStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify(currentUser));
      return;
    }
    localStorage.removeItem(AUTH_STORAGE_KEY);
  }, [currentUser]);

  useEffect(() => {
    window.addEventListener('mousemove', handleVerticalResize);
    window.addEventListener('mouseup', stopVerticalResize);

    return () => {
      window.removeEventListener('mousemove', handleVerticalResize);
      window.removeEventListener('mouseup', stopVerticalResize);
    };
  }, [handleVerticalResize, stopVerticalResize]);

  const handleAuthSubmit = async () => {
    setAuthError(null);
    const email = authEmail.trim().toLowerCase();
    if (!email || !authPassword.trim()) {
      setAuthError('Email and password are required.');
      return;
    }

    try {
      const user = authMode === 'register'
        ? await register(email, authPassword, authName.trim() || email.split('@')[0])
        : await login(email, authPassword);
      const normalized = { id: user.id, email: user.email, full_name: user.name };
      setCurrentUser(normalized);
      await loadUserProjects(normalized.email);
    } catch (e: any) {
      setAuthError(e?.message ?? 'Authentication failed');
    }
  };

  const resetNewProjectForm = () => {
    setShowNewProjectForm(false);
    setProjectFlow('connect_existing');
    setNewProjectName('');
    setNewProjectMode('existing');
    setNewProjectConfig(defaultConfigByMode.existing);
    setNewProjectError(null);
    setConnectionTestStatus('idle');
  };

  const mapDbTypeToEngine = (type: DbType): 'postgres' | 'mysql' => (type === 'mysql' ? 'mysql' : 'postgres');

  const testProjectConnection = async () => {
    setNewProjectError(null);
    setConnectionTestStatus('idle');

    if (!newProjectConfig.database.trim()) return setNewProjectError('Database name is required.');
    if (newProjectConfig.type !== 'sqlite' && (!newProjectConfig.host.trim() || !newProjectConfig.username.trim() || !newProjectConfig.port)) {
      return setNewProjectError('Host, port and username are required for this database type.');
    }

    setIsTestingConnection(true);
    try {
      await quickTestProjectConnection({
        engine: mapDbTypeToEngine(newProjectConfig.type),
        host: newProjectConfig.type === 'sqlite' ? 'localhost' : newProjectConfig.host,
        port: newProjectConfig.type === 'sqlite' ? 5432 : newProjectConfig.port,
        database: newProjectConfig.database,
        username: newProjectConfig.type === 'sqlite' ? 'postgres' : newProjectConfig.username,
        password: newProjectConfig.password,
      });
      setConnectionTestStatus('success');
    } catch (e: any) {
      setConnectionTestStatus('error');
      setNewProjectError(e?.message ?? 'Connection test failed.');
    } finally {
      setIsTestingConnection(false);
    }
  };

  const reconnectSelectedProject = async () => {
    if (!currentUser?.email || !selectedProjectId) return;
    setIsReconnectingProject(true);
    setWorkspaceError(null);
    try {
      const refreshed = await reconnectProject(selectedProjectId, currentUser.email);
      const mapped = fromApiProject(refreshed);
      saveProject(selectedProjectId, () => mapped);
    } catch (e: any) {
      setWorkspaceError(e?.message ?? 'Failed to reconnect project database.');
    } finally {
      setIsReconnectingProject(false);
    }
  };

  const createProjectAction = async () => {
    if (!currentUser) return;
    setNewProjectError(null);
    if (!newProjectName.trim()) return setNewProjectError('Project name is required.');
    if (projectFlow === 'connect_existing' && connectionTestStatus !== 'success') {
      return setNewProjectError('Please test and confirm the connection before creating the project.');
    }

    setIsCreatingProject(true);
    try {
      const targetMode: ProjectMode = projectFlow === 'connect_existing' ? 'existing' : newProjectMode;
      const credentials = projectFlow === 'create_new'
        ? buildCreateModeConfig(newProjectMode, newProjectConfig.type, newProjectName)
        : newProjectConfig;
      const created = await createProject({
        owner_email: currentUser.email,
        name: newProjectName.trim(),
        mode: targetMode,
        credentials: {
          engine: mapDbTypeToEngine(credentials.type),
          host: credentials.host,
          port: credentials.port,
          database: credentials.database,
          username: credentials.username,
          password: credentials.password,
        },
      });

      const mapped = fromApiProject(created);
      setProjects((prev) => [mapped, ...prev]);
      setSelectedProjectId(mapped.id);
      resetNewProjectForm();
    } catch (e: any) {
      setNewProjectError(e?.message ?? 'Cannot create project.');
    } finally {
      setIsCreatingProject(false);
    }
  };

  const sendMessage = async (text: string) => {
    if (!selectedProject?.threadId) return;
    const userMessage: ChatMessage = { id: `user-${Date.now()}`, type: 'user', content: text, timestamp: new Date().toISOString() };
    saveProject(selectedProject.id, (old) => ({ ...old, messages: [...old.messages, userMessage] }));

    try {
      const response = await sendChatMessage(selectedProject.threadId, text);
      const serverMessage = response.data?.[0];
      const sql = typeof serverMessage?.sql_query === 'string' ? serverMessage.sql_query.trim() : '';
      const assistantMessage: ChatMessage = {
        id: `assistant-${Date.now()}`,
        type: 'assistant',
        content: serverMessage?.content ?? 'No response from assistant.',
        sql: sql || undefined,
        timestamp: new Date().toISOString(),
      };

      saveProject(selectedProject.id, (old) => {
        const queryResults = Array.isArray(serverMessage?.rows) ? serverMessage.rows : null;
        const firstRow = queryResults?.[0];
        const columns =
            firstRow && typeof firstRow === 'object' && !Array.isArray(firstRow)
                ? Object.keys(firstRow)
                : [];

        const nextLastResult =
            queryResults && columns.length
                ? {
                  columns,
                  rows: queryResults.map((row: Record<string, unknown>) => columns.map((col) => row[col])),
                  rowCount: queryResults.length,
                  executionTime: 0,
                }
                : old.lastResult;

        return {
          ...old,
          messages: [...old.messages, assistantMessage],
          currentSQL: sql || old.currentSQL,
          lastResult: nextLastResult,
        };
      });
    } catch (e: any) {
      setWorkspaceError(e?.message ?? 'Chat request failed');
    }
  };

  const executeQuery = async (sql: string) => {
    if (!selectedProject?.threadId) return;
    if (!isLikelySqlQuery(sql)) {
      setWorkspaceError('Invalid SQL query. Please enter a valid SQL statement (SELECT, INSERT, UPDATE, DELETE, CREATE, etc.).');
      return;
    }
    setWorkspaceError(null);
    setIsExecuting(true);
    try {
      const started = performance.now();
      const { query_results } = await executeSql(selectedProject.threadId, sql);
      const firstRow = query_results?.[0];
      const columns = firstRow && typeof firstRow === 'object' && !Array.isArray(firstRow) ? Object.keys(firstRow) : [];
      const rows = columns.length ? query_results.map((row: Record<string, unknown>) => columns.map((col) => row[col])) : [];
      saveProject(selectedProject.id, (old) => ({
        ...old,
        currentSQL: sql,
        lastResult: { columns, rows, rowCount: rows.length, executionTime: Math.round(performance.now() - started) },
      }));
    } catch (e: any) {
      setWorkspaceError(e?.message ?? 'SQL execution failed.');
    } finally {
      setIsExecuting(false);
    }
  };

  const inviteMember = async () => {
    if (!currentUser || !selectedProject || !inviteEmail.trim()) return;
    try {
      const updated = await inviteToProject(selectedProject.id, {
        user_email: currentUser.email,
        invite_email: inviteEmail.trim().toLowerCase(),
        role: inviteRole,
      });
      saveProject(selectedProject.id, (old) => ({ ...old, members: updated.members }));
      setInviteEmail('');
    } catch (e: any) {
      setWorkspaceError(e?.message ?? 'Invite failed');
    }
  };

  const exportSqlDump = () => {
    if (!selectedProject) return;
    const sqlBlocks = selectedProject.messages.filter((m) => m.sql).map((m, i) => `-- Generated SQL #${i + 1}\n${m.sql}`).join('\n\n');
    const dump = [`-- SQL dump for project: ${selectedProject.name}`, sqlBlocks || '-- No SQL statements available yet.', '', selectedProject.currentSQL].join('\n');
    const blob = new Blob([dump], { type: 'text/sql' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${selectedProject.name.replace(/\s+/g, '_').toLowerCase()}_dump.sql`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const importSqlDump = async (file: File) => {
    if (!selectedProject?.threadId) return;
    const text = await file.text();
    const statements = text.replace(/--.*$/gm, '').split(/;\s*\n/).map((s) => s.trim()).filter(Boolean);
    if (!statements.length) return setWorkspaceError('No executable SQL statements found in this file.');

    setIsExecuting(true);
    try {
      for (const statement of statements) {
        await executeSql(selectedProject.threadId, statement);
      }
      saveProject(selectedProject.id, (old) => ({
        ...old,
        messages: [...old.messages, {
          id: `import-${Date.now()}`,
          type: 'assistant',
          content: `Imported ${statements.length} SQL statement(s).`,
          timestamp: new Date().toISOString(),
        }],
      }));
    } catch (e: any) {
      setWorkspaceError(e?.message ?? 'Import failed');
    } finally {
      setIsExecuting(false);
    }
  };

  if (!currentUser) {
    if (isRestoringSession) {
      return (
        <div className="min-h-screen bg-slate-950 text-white flex items-center justify-center">
          <div className="text-slate-300">Restoring session...</div>
        </div>
      );
    }

    return (
      <div className="min-h-screen bg-slate-950 text-white flex items-center justify-center p-4 relative overflow-hidden">
        <div className="absolute inset-0 bg-[radial-gradient(circle_at_top,rgba(37,99,235,0.25),transparent_52%),radial-gradient(circle_at_bottom_right,rgba(20,184,166,0.16),transparent_36%)]" />
        <div className="relative bg-slate-900/90 backdrop-blur-md w-full max-w-md rounded-2xl p-7 border border-slate-700 shadow-2xl">
          <div className="flex flex-col items-center text-center mb-6">
            <img src={askDbLogo} alt="AskDB logo" className="h-14 md:h-16 w-auto mb-5 object-contain" />
            <h1 className="text-3xl font-bold tracking-tight mb-1">AskDB</h1>
            <p className="text-slate-300 text-sm">AI workspace for your SQL projects.</p>
          </div>
          <div className="flex gap-2 mb-4 rounded-xl p-1 bg-slate-800 border border-slate-700">
            <button className={`flex-1 py-2 rounded-lg transition-colors ${authMode === 'login' ? 'bg-blue-600' : 'bg-transparent hover:bg-slate-700'}`} onClick={() => setAuthMode('login')}>Login</button>
            <button className={`flex-1 py-2 rounded-lg transition-colors ${authMode === 'register' ? 'bg-blue-600' : 'bg-transparent hover:bg-slate-700'}`} onClick={() => setAuthMode('register')}>Register</button>
          </div>
          {authMode === 'register' && <input className="w-full mb-3 rounded-xl bg-slate-800 border border-slate-700 p-3 outline-none focus:ring-2 focus:ring-blue-500" placeholder="Full name" value={authName} onChange={(e) => setAuthName(e.target.value)} />}
          <input className="w-full mb-3 rounded-xl bg-slate-800 border border-slate-700 p-3 outline-none focus:ring-2 focus:ring-blue-500" placeholder="Email" value={authEmail} onChange={(e) => setAuthEmail(e.target.value)} />
          <input type="password" className="w-full mb-3 rounded-xl bg-slate-800 border border-slate-700 p-3 outline-none focus:ring-2 focus:ring-blue-500" placeholder="Password" value={authPassword} onChange={(e) => setAuthPassword(e.target.value)} />
          {authError && <div className="mb-3 text-sm text-red-300 bg-red-900/30 border border-red-800 rounded-xl p-2">{authError}</div>}
          <button className="w-full py-3 rounded-xl bg-blue-600 hover:bg-blue-500 transition-colors font-semibold" onClick={handleAuthSubmit}>{authMode === 'login' ? 'Sign in' : 'Create account'}</button>
        </div>
      </div>
    );
  }

  return (
    <div className="h-screen bg-gray-900 text-white flex">
      <aside className="w-80 border-r border-gray-700 p-4 flex flex-col">
        <div className="flex items-center gap-3 mb-5 pb-5 border-b border-gray-700">
          <img
              src={askDbLogo}
              alt="AskDB logo"
              className="h-9 md:h-10 w-auto object-contain shrink-0"
          />
        </div>
        <div className="flex items-center justify-between mb-4">
          <div><p className="text-xs text-gray-400">Signed in as</p><p className="font-semibold">{currentUser.full_name}</p></div>
          <button onClick={() => { setCurrentUser(null); setProjects([]); setSelectedProjectId(null); }} className="p-2 rounded bg-gray-700 hover:bg-gray-600" title="Logout"><LogOut className="h-4 w-4" /></button>
        </div>
        <button className="mb-4 py-2 rounded bg-blue-600 hover:bg-blue-500 flex items-center justify-center gap-2" onClick={() => setShowNewProjectForm(true)}><Plus className="h-4 w-4" /> New Database Project</button>
        <div className="flex-1 overflow-y-auto space-y-2">
          {projects.map((project) => (
            <button key={project.id} onClick={() => setSelectedProjectId(project.id)} className={`w-full text-left p-3 rounded border ${selectedProjectId === project.id ? 'border-blue-500 bg-blue-900/20' : 'border-gray-700 bg-gray-800'}`}>
              <p className="font-medium">{project.name}</p>
              <p className="text-xs text-gray-400 mt-1">{project.dbConfig.type} · {project.dbConfig.database}</p>
              <p className="text-xs text-gray-500 mt-1">Mode: {project.mode}</p>
            </button>
          ))}
          {!projects.length && <p className="text-sm text-gray-500">No database projects yet.</p>}
        </div>
      </aside>

      <main className="flex-1 flex flex-col">
        {!selectedProject ? <div className="h-full flex items-center justify-center text-gray-400">Select a project from the dashboard, or create a new one.</div> : (
          <>
            <div className="px-6 py-4 border-b border-gray-700 bg-gray-800 flex items-center justify-between">
              <div className="flex items-center gap-3"><Database className="h-6 w-6 text-blue-400" /><div><h2 className="font-semibold">{selectedProject.name}</h2><p className="text-xs text-gray-400">{selectedProject.dbConfig.host}:{selectedProject.dbConfig.port} · {selectedProject.dbConfig.database}</p></div></div>
              <div className="flex items-center gap-2">
                <button
                  className="px-3 py-1.5 rounded bg-blue-700 hover:bg-blue-600 text-sm disabled:bg-blue-900"
                  onClick={reconnectSelectedProject}
                  disabled={isReconnectingProject}
                >
                  {isReconnectingProject ? 'Reconnecting...' : 'Reconnect'}
                </button>
                <button className="px-3 py-1.5 rounded bg-gray-700 hover:bg-gray-600 text-sm flex items-center gap-1" onClick={exportSqlDump}><Download className="h-4 w-4" /> Export SQL dump</button>
                <button className="px-3 py-1.5 rounded bg-gray-700 hover:bg-gray-600 text-sm flex items-center gap-1" onClick={() => importRef.current?.click()}><Upload className="h-4 w-4" /> Import SQL dump</button>
                <input ref={importRef} type="file" className="hidden" accept=".sql,text/sql" onChange={(e) => e.target.files?.[0] && importSqlDump(e.target.files[0])} />
              </div>
            </div>
            <div className="px-6 py-3 border-b border-gray-700 bg-gray-800/70 flex flex-wrap items-center gap-3">
              <div className="flex items-center gap-2 text-sm"><Users className="h-4 w-4 text-blue-300" /><span>Members: {selectedProject.members.length}</span></div>
              <input className="bg-gray-700 rounded px-2 py-1 text-sm" placeholder="Invite user email" value={inviteEmail} onChange={(e) => setInviteEmail(e.target.value)} />
              <select className="bg-gray-700 rounded px-2 py-1 text-sm" value={inviteRole} onChange={(e) => setInviteRole(e.target.value as ProjectMember['role'])}><option value="viewer">Viewer</option><option value="editor">Editor</option><option value="owner">Owner</option></select>
              <button className="px-3 py-1 rounded bg-blue-600 text-sm hover:bg-blue-500" onClick={inviteMember}>Add member</button>
              <div className="text-xs text-gray-400 flex items-center gap-1"><Shield className="h-3 w-3" /> {selectedProject.members.map((m) => `${m.email} (${m.role})`).join(', ')}</div>
            </div>
            {isReconnectingProject && <div className="m-4 p-3 rounded border border-blue-700 bg-blue-900/20 text-blue-200 text-sm">Reconnecting to project database and refreshing schema...</div>}
            {workspaceError && <div className="m-4 p-3 rounded border border-red-700 bg-red-900/20 text-red-300 text-sm">{workspaceError}</div>}
            <div className="flex-1 min-h-0 flex overflow-hidden">
              <div className="w-1/3 min-h-0 border-r border-gray-700">
                <ChatInterface
                    messages={selectedProject.messages}
                    onSendMessage={sendMessage}
                    onUseSQL={(sql) => saveProject(selectedProject.id, (old) => ({ ...old, currentSQL: sql }))}
                    onRunSQL={executeQuery}
                />
              </div>

              <div ref={rightPaneRef} className="flex-1 min-h-0 flex flex-col overflow-hidden">
                <div
                    className="min-h-0 border-b border-gray-700"
                    style={{ height: `${sqlEditorHeight}px` }}
                >
                  <SQLEditor
                      sql={selectedProject.currentSQL}
                      onChange={(sql) => saveProject(selectedProject.id, (old) => ({ ...old, currentSQL: sql }))}
                      onExecute={executeQuery}
                      isExecuting={isExecuting}
                  />
                </div>

                <div
                    className="h-2 shrink-0 cursor-row-resize bg-gray-800 hover:bg-blue-600 active:bg-blue-500 transition-colors"
                    onMouseDown={startVerticalResize}
                    title="Drag to resize panels"
                />

                <div className="flex-1 min-h-0">
                  <ResultsTable
                      result={selectedProject.lastResult}
                      error={workspaceError}
                      isExecuting={isExecuting}
                  />
                </div>
              </div>
            </div>
          </>
        )}
      </main>

      {showNewProjectForm && (
        <div className="fixed inset-0 bg-black/70 flex items-center justify-center p-4">
          <div className="w-full max-w-xl bg-gray-800 rounded-lg p-6 border border-gray-700">
            <h3 className="text-xl font-semibold mb-4">Create database project</h3>
            <p className="text-sm text-gray-400 mb-4">Choose whether to connect an existing database or create a new database workspace.</p>
            <div className="grid grid-cols-2 gap-2 mb-4">
              <button className={`py-2 rounded ${projectFlow === 'connect_existing' ? 'bg-blue-600' : 'bg-gray-700'}`} onClick={() => { setProjectFlow('connect_existing'); setNewProjectMode('existing'); setNewProjectConfig(defaultConfigByMode.existing); setConnectionTestStatus('idle'); }}>Connect existing DB</button>
              <button className={`py-2 rounded ${projectFlow === 'create_new' ? 'bg-blue-600' : 'bg-gray-700'}`} onClick={() => { setProjectFlow('create_new'); setNewProjectMode('local'); setNewProjectConfig(defaultConfigByMode.local); setConnectionTestStatus('idle'); }}>Create new DB</button>
            </div>
            <input className="w-full rounded bg-gray-700 p-2 mb-3" placeholder="Project name" value={newProjectName} onChange={(e) => setNewProjectName(e.target.value)} />
            {projectFlow === 'connect_existing' ? (
              <>
                <div className="grid grid-cols-3 gap-2 mb-3">
                  {(['postgresql', 'mysql', 'sqlite'] as DbType[]).map((type) => (
                    <button key={type} className={`py-2 rounded capitalize ${newProjectConfig.type === type ? 'bg-blue-600' : 'bg-gray-700'}`} onClick={() => { setNewProjectConfig((prev) => ({ ...prev, type })); setConnectionTestStatus('idle'); }}>
                      {type}
                    </button>
                  ))}
                </div>
                <div className="grid grid-cols-2 gap-3 mb-3">
                  <input className="rounded bg-gray-700 p-2" placeholder="Host" value={newProjectConfig.host} onChange={(e) => { setNewProjectConfig((prev) => ({ ...prev, host: e.target.value })); setConnectionTestStatus('idle'); }} />
                  <input className="rounded bg-gray-700 p-2" placeholder="Port" type="number" value={newProjectConfig.port} onChange={(e) => { setNewProjectConfig((prev) => ({ ...prev, port: Number(e.target.value) })); setConnectionTestStatus('idle'); }} />
                  <input className="rounded bg-gray-700 p-2" placeholder="Database" value={newProjectConfig.database} onChange={(e) => { setNewProjectConfig((prev) => ({ ...prev, database: e.target.value })); setConnectionTestStatus('idle'); }} />
                  <input className="rounded bg-gray-700 p-2" placeholder="Username" value={newProjectConfig.username} onChange={(e) => { setNewProjectConfig((prev) => ({ ...prev, username: e.target.value })); setConnectionTestStatus('idle'); }} />
                  <input className="rounded bg-gray-700 p-2 col-span-2" placeholder="Password" type="password" value={newProjectConfig.password} onChange={(e) => { setNewProjectConfig((prev) => ({ ...prev, password: e.target.value })); setConnectionTestStatus('idle'); }} />
                </div>
                <div className="flex items-center gap-2 mb-3">
                  <button className="px-3 py-2 rounded bg-emerald-600 hover:bg-emerald-500 disabled:bg-emerald-800" onClick={testProjectConnection} disabled={isTestingConnection}>
                    {isTestingConnection ? 'Testing...' : 'Test connection'}
                  </button>
                  {connectionTestStatus === 'success' && <span className="text-xs text-emerald-300">Connection successful</span>}
                  {connectionTestStatus === 'error' && <span className="text-xs text-red-300">Connection failed</span>}
                </div>
              </>
            ) : (
              <>
                <div className="grid grid-cols-2 gap-2 mb-3">
                  <button className={`py-2 rounded ${newProjectMode === 'local' ? 'bg-blue-600' : 'bg-gray-700'}`} onClick={() => { setNewProjectMode('local'); setNewProjectConfig((prev) => buildCreateModeConfig('local', prev.type, newProjectName)); }}>Create AskDB database</button>
                  <button className={`py-2 rounded ${newProjectMode === 'supabase' ? 'bg-blue-600' : 'bg-gray-700'}`} onClick={() => { setNewProjectMode('supabase'); setNewProjectConfig(buildCreateModeConfig('supabase', 'postgresql', newProjectName)); }}>Create Supabase database</button>
                </div>
                <div className="grid grid-cols-2 gap-2 mb-3">
                  {(['postgresql', 'mysql'] as DbType[]).map((type) => (
                    <button
                      key={type}
                      className={`py-2 rounded capitalize ${newProjectConfig.type === type ? 'bg-blue-600' : 'bg-gray-700'} disabled:opacity-60`}
                      disabled={newProjectMode === 'supabase' && type !== 'postgresql'}
                      onClick={() => setNewProjectConfig((prev) => buildCreateModeConfig(newProjectMode, type, newProjectName))}
                    >
                      {type}
                    </button>
                  ))}
                </div>
                <p className="text-xs text-gray-400 mb-3">
                  To create a new database, enter only the project name and select the database type. All other parameters will be configured automatically.
                </p>
              </>
            )}
            {newProjectError && <div className="text-sm text-red-300 mb-3">{newProjectError}</div>}
            <div className="flex justify-end gap-2"><button className="px-3 py-2 rounded bg-gray-700 hover:bg-gray-600" onClick={resetNewProjectForm}>Cancel</button><button className="px-3 py-2 rounded bg-blue-600 hover:bg-blue-500 disabled:bg-blue-900" onClick={createProjectAction} disabled={isCreatingProject}>{isCreatingProject ? 'Connecting...' : 'Create project'}</button></div>
          </div>
        </div>
      )}
    </div>
  );
}

export default App;
