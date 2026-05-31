export type Engine = 'postgres' | 'mysql' | 'clickhouse' | 'plsql';

export interface InitPayload {
    engine: Engine;
    host: string;
    port?: number;
    database: string;
    username: string;
    password?: string;
    ssl?: boolean;
}

export interface InitResponse {
    thread_id: string;
    schema: string;
}

export interface ChatSendBody {
    role: 'user';
    content: string;
    sql_query?: string | null;
    query_results?: any[] | null;
}

export interface ChatMessageFromServer {
    role: 'assistant' | 'user';
    content: string;
    sql_query?: string | null;
    rows?: any[] | null;
    query_results?: any[] | null;
}

export interface ChatResponse {
    chat_id: string;
    data: ChatMessageFromServer[];
}

export interface ExecuteSqlResponse {
    query_results: any[];
}

export interface AuthResponse {
    id: string;
    email: string;
    name: string;
}

export interface PersistedMessageRecord {
    id: string;
    role: 'assistant' | 'user';
    content: string;
    sql_query?: string | null;
    rows?: any[] | null;
    created_at: string;
}

export interface ProjectRecord {
    id: string;
    name: string;
    mode: 'existing' | 'supabase' | 'local';
    owner_email: string;
    members: { email: string; role: 'owner' | 'editor' | 'viewer' }[];
    thread_id: string;
    schema: string;
    credentials: {
        engine: Engine;
        host: string;
        port: number;
        username: string;
        password: string;
        database: string;
    };
    current_sql?: string | null;
    last_result?: { query_results?: any[] } | null;
    messages?: PersistedMessageRecord[];
}

const RAW_BASE_URL = import.meta.env.VITE_API_BASE_URL ?? 'http://localhost:8000/v1';
const BASE_URL = RAW_BASE_URL.startsWith('http')
    ? RAW_BASE_URL
    : `${window.location.origin}${RAW_BASE_URL.startsWith('/') ? RAW_BASE_URL : `/${RAW_BASE_URL}`}`;

async function parseOrThrow(res: Response, fallback: string) {
    if (res.ok) return res.json();
    try {
        const j = await res.json();
        const msg = j?.detail?.error ?? j?.detail ?? fallback;
        throw new Error(typeof msg === 'string' ? msg : fallback);
    } catch {
        throw new Error(fallback);
    }
}

export async function register(email: string, password: string, name: string): Promise<AuthResponse> {
    const res = await fetch(`${BASE_URL}/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password, name }),
    });
    return parseOrThrow(res, 'Registration failed');
}

export async function login(email: string, password: string): Promise<AuthResponse> {
    const res = await fetch(`${BASE_URL}/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password }),
    });
    return parseOrThrow(res, 'Login failed');
}

export async function listProjects(userEmail: string): Promise<ProjectRecord[]> {
    const url = new URL(`${BASE_URL}/projects`);
    url.searchParams.set('user_email', userEmail);
    const res = await fetch(url.toString(), {
        credentials: 'include'
    });
    const parsed = await parseOrThrow(res, 'Failed to load projects');
    return parsed.projects ?? [];
}

export async function createProject(payload: {
    owner_email: string;
    name: string;
    mode: 'existing' | 'supabase' | 'local';
    credentials: {
        engine: Engine;
        host: string;
        port: number;
        database: string;
        username: string;
        password: string;
    };
}): Promise<ProjectRecord> {
    const res = await fetch(`${BASE_URL}/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
    });
    return parseOrThrow(res, 'Failed to create project');
}

export async function inviteToProject(projectId: string, payload: { user_email: string; invite_email: string; role: 'owner' | 'editor' | 'viewer' }) {
    const res = await fetch(`${BASE_URL}/projects/${encodeURIComponent(projectId)}/invite`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
    });
    return parseOrThrow(res, 'Failed to invite member');
}

export async function reconnectProject(projectId: string, userEmail: string): Promise<ProjectRecord> {
    const url = new URL(`${BASE_URL}/projects/${encodeURIComponent(projectId)}/reconnect`);
    url.searchParams.set('user_email', userEmail);
    const res = await fetch(url.toString(), {
        method: 'POST',
        credentials: 'include'
    });
    return parseOrThrow(res, 'Failed to reconnect project');
}

export async function quickTestProjectConnection(payload: InitPayload): Promise<{ status: string }> {
    const res = await fetch(`${BASE_URL}/projects/connection-test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        credentials: 'include'
    });
    return parseOrThrow(res, 'Connection test failed');
}

export async function initConversation(payload: InitPayload, signal?: AbortSignal): Promise<InitResponse> {
    const res = await fetch(`${BASE_URL}/conversation/init`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal,
        credentials: 'include'
    });
    return parseOrThrow(res, 'Init failed');
}

export async function testConnection(signal?: AbortSignal): Promise<InitResponse> {
    const url = new URL(`${BASE_URL}/conversation/init`);
    url.searchParams.set('use_test_db', 'true');

    const res = await fetch(url.toString(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
        signal,
        credentials: 'include'
    });

    return parseOrThrow(res, 'Connection test failed');
}

export async function sendChatMessage(threadId: string, content: string, signal?: AbortSignal): Promise<ChatResponse> {
    const body: ChatSendBody = { role: 'user', content };
    const res = await fetch(`${BASE_URL}/conversation/${encodeURIComponent(threadId)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal,
        credentials: 'include'
    });
    return parseOrThrow(res, 'Chat request failed');
}

export async function executeSql(threadId: string, sql: string, signal?: AbortSignal): Promise<ExecuteSqlResponse> {
    const res = await fetch(`${BASE_URL}/conversation/${encodeURIComponent(threadId)}/sql`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: sql }),
        signal,
        credentials: 'include'
    });
    return parseOrThrow(res, 'SQL execution failed');
}
