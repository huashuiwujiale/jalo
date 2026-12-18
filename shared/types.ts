export type Status = 'queued' | 'running' | 'waiting' | 'completed' | 'failed' | 'cancelled' | 'interrupted';
export const busyStatuses: Status[] = ['queued', 'running', 'waiting'];
export type ThinkingMode = 'auto' | 'on' | 'off';
export interface Settings {
  thinking?: ThinkingMode;
  provider?: 'lmstudio' | 'ollama';
  lmStudioReasoning?: 'auto' | 'off';
  baseUrl: string; token: string; model: string; temperature: number;
  contextLength: number; maxTokens: number; maxSteps: number; commandTimeout: number;
}
export const defaults: Settings = {
  provider: 'lmstudio',
  lmStudioReasoning: 'auto',
  baseUrl: 'http://127.0.0.1:1234', token: '', model: '', temperature: 0.2,
  contextLength: 16384, maxTokens: 2048, maxSteps: 30, commandTimeout: 60,
};
export interface LocalModel {
  key: string; name: string; size: number; maxContext: number;
  thinking?: { default?: boolean };
  toolUse?: boolean; instances: { id: string; contextLength: number }[];
}
export interface Project { id: string; name: string; path: string; removedAt?: number }
export interface ToolCall { id: string; type: 'function'; function: { name: string; arguments: string } }
export interface Message {
  role: 'system' | 'user' | 'assistant' | 'tool'; content: string | null;
  tool_calls?: ToolCall[]; tool_call_id?: string;
  contextMemory?: import('./context').ContextMemory;
  attachment?: { runId: string; summary: string; content?: string };
}
export type Mode = 'execute' | 'plan' | 'review';
export interface Progress { phase: 'queued' | 'preparing' | 'connecting' | 'loading' | 'probing' | 'waiting_model' | 'generating' | 'tool' | 'approval' | 'command' | 'stopping'; since: number; endedAt?: number; step?: number; maxSteps?: number; tool?: string }
export interface FileReference { projectId: string; path: string; startLine: number; endLine: number; version: string; scope?: 'file' | 'lines' }
export interface CapturedReference extends FileReference { content: string }
export interface FilePage { path: string; version: string; totalLines: number; startLine: number; endLine: number; content: string; hasMore: boolean }
export interface CheckResult { path: string; status: 'passed' | 'failed' | 'skipped'; parser: string; message: string; at: number; version: string }
interface WriteCheckpoint extends Change { id: string; runId: string; beforeVersion: string | null; afterVersion: string; check: CheckResult; state: 'prepared' | 'written' | 'reverted' | 'uncertain'; revertedAt?: number }
export interface RunChange extends WriteCheckpoint { pendingWrite?: WriteCheckpoint }
export interface CommandSession { tty?: boolean; background?: boolean; id: string; command: string; cwd: string; startedAt: number; endedAt?: number; status: 'running' | 'completed' | 'interrupted'; exitCode?: number; timedOut?: boolean; totalBytes?: number; outputBytes?: number; outputTruncated?: boolean; tail?: string }
export interface CommandView extends Omit<CommandSession, 'tail'> { hasTail?: boolean }
export interface CommandOutputPage { text: string; next: number; totalBytes: number; hasMore: boolean }
export interface GitFile { path: string; originalPath?: string; index: string; workingTree: string }
export interface GitStatus { available: boolean; files: GitFile[]; truncated: boolean }
export interface GitPatch { path: string; version: string; patch: string; truncated: boolean; deleted: boolean }
export interface GitReview { path: string; version: string }
export interface Run { thinking?: ThinkingMode; stopReason?: import('./continuation').StopReason; handoff?: import('./continuation').ContinuationCheckpoint; continuation?: import('./continuation').ContinuationLink; gitReview?: GitReview & { patch: string }; commands?: CommandSession[]; id: string; taskId: string; mode: Mode; model?: string; input: string; createdAt: number; endedAt?: number; status: Status; references: CapturedReference[]; changes: RunChange[]; checks: CheckResult[]; attachmentContent?: string; planText?: string; planRunId?: string; reviewRunId?: string; error?: string; progress?: Progress; contextUsage?: import('./context').ContextUsage }
export interface SubmitInput { thinking?: ThinkingMode; continuation?: { runId: string; version: string }; gitReview?: GitReview; projectId: string; prompt: string; taskId?: string; model?: string; mode?: Mode; references?: FileReference[]; planRunId?: string; reviewRunId?: string }
export interface RollbackPreview { token: string; patch: string; path: string; createsRecoveryCopy: boolean }
export interface Change { path: string; before: string | null; after: string; patch: string }
export interface Approval { tty?: boolean; background?: boolean; id: string; command: string; cwd: string; timeout: number }
export interface Event { id: string; at: number; kind: 'message' | 'tool' | 'output' | 'notice' | 'error'; text: string; role?: string; incomplete?: true; runId?: string; toolCallId?: string; toolPhase?: 'call' | 'result' | 'error' }
export interface EventPage { events: Event[]; start: number; hasMore: boolean; total: number }
export type EventCursor =
  | { before?: string; after?: never; around?: never }
  | { before?: never; after: string; around?: never }
  | { before?: never; after?: never; around: string };
export interface RunEvidence { successfulTools: string[]; changedFiles: string[] }
export interface Followup { thinking?: ThinkingMode; gitReview?: GitReview; id: string; prompt: string; kind: 'queue' | 'steer'; createdAt: number; model: string; mode: Mode; reviewRunId?: string; references?: FileReference[] }
export interface Task {
  contextStart?: number;
  followups?: Followup[];
  archivedAt?: number;
  eventCount?: number; historyIncomplete?: boolean; userRequests?: string[];
  id: string; projectId: string; title: string; model: string; status: Status; createdAt: number; queuedAt?: number;
  messages: Message[]; events: Event[]; changes: Change[]; approval?: Approval; error?: string; lastRun?: RunEvidence; mode?: Mode; runs?: Run[]; currentRunId?: string; legacy?: boolean;
}
export interface TaskSummary extends Pick<Task, 'id' | 'projectId' | 'title' | 'model' | 'status' | 'createdAt' | 'queuedAt' | 'archivedAt' | 'currentRunId' | 'mode' | 'error' | 'legacy' | 'historyIncomplete'> {
  revision: number; eventCount: number; changeCount: number; runIds: string[]; requestCount: number;
}
export interface TaskQuery { projectId?: string; visibleProjectsOnly?: boolean; archived?: boolean; query?: string; limit?: number; cursor?: { createdAt: number; id: string } }
export interface TaskPage { tasks: TaskSummary[]; next?: { createdAt: number; id: string }; counts: [number, number] }
export interface ChangeView { path: string; changed: boolean; patchVersion: string }
export interface RunChangeView extends ChangeView, Pick<RunChange, 'id' | 'runId' | 'state' | 'check' | 'revertedAt'> { hasPendingWrite?: boolean }
export interface RunView extends Omit<Run, 'references' | 'changes' | 'attachmentContent' | 'planText' | 'gitReview' | 'handoff' | 'continuation' | 'commands'> { hasHandoff?: boolean; continuation?: { runId: string }; gitReview?: GitReview; references: FileReference[]; changes: RunChangeView[]; hasPlan: boolean; commands?: CommandView[] }
export interface StreamState { taskId: string; runId: string; version: number; text: string; ended: boolean }
export interface StreamFrame extends Omit<StreamState, 'ended'> { kind: 'reset' | 'append' | 'end'; offset: number }
export interface TaskDetail extends Omit<Task, 'messages' | 'runs' | 'changes' | 'contextStart'> { revision: number; runs: RunView[]; changes: ChangeView[]; stream?: StreamState }
export interface Snapshot { sequence: number; catalogVersion?: number; projects: Project[]; tasks: TaskSummary[]; settings: Settings; activeId?: string; evaluations?: import('./evaluation').EvaluationReport[] }
export interface AppUpdate extends Partial<Pick<Snapshot, 'projects' | 'settings' | 'evaluations' | 'catalogVersion'>> { sequence: number; tasks: TaskSummary[]; activeId?: string }
export interface AppInfo {
  version: string; packaged: boolean; platform: string; arch: string;
  electron: string; chrome: string; node: string; osRelease: string;
  dataDirectory: string; logDirectory: string; logsAvailable: boolean;
}
export type EngineEvent = (
  | { type: 'managed-command'; approval: Approval }
  | { type: 'command-status'; id: string; commandId: string }
  | { type: 'followup-applied'; id: string }
  | { type: 'context'; usage: import('./context').ContextUsage }
  | { type: 'progress'; progress: Progress }
  | { type: 'command'; command: CommandSession }
  | { type: 'process'; pid: number; running: boolean }
  | { type: 'delta'; text: string }
  | { type: 'event'; event: Event }
  | { type: 'messages'; messages: Message[] }
  | { type: 'attachment-request'; id: string; sourceRunId: string; file?: string; offset: number }
  | { type: 'check'; check: CheckResult }
  | { type: 'checkpoint'; checkpoint: RunChange }
  | { type: 'change'; change: Change; checkpoint?: RunChange }
  | { type: 'approval'; approval: Approval }
  | { type: 'approval-resolved' }
  | { type: 'done'; status: Status; stopReason?: import('./continuation').StopReason; error?: string; evidence?: RunEvidence; result?: string }) & { runId?: string };
export interface Api {
  loadSession(): Promise<{ state: import('./session').SessionState; warning?: string }>;
  saveView(view: import('./session').SessionView): Promise<void>;
  flushView(view: import('./session').SessionView): { ok: boolean; error?: string };
  startEvaluation(): Promise<string>;
  stopEvaluation(id: string): Promise<void>;
  appInfo(): Promise<AppInfo>;
  openDataDirectory(): Promise<void>;
  exportDiagnostics(): Promise<string | null>;
  openLink(url: string): Promise<void>;
  copyText(text: string): Promise<void>;
  snapshot(): Promise<Snapshot>;
  addProject(): Promise<Project | null>;
  removeProject(projectId: string): Promise<void>;
  renameTask(taskId: string, title: string): Promise<void>;
  archiveTask(taskId: string, archived: boolean): Promise<void>;
  taskEvents(input: { taskId: string } & EventCursor): Promise<EventPage>;
  taskDetail(taskId: string): Promise<TaskDetail>;
  taskSummary(taskId: string): Promise<TaskSummary>;
  taskPage(input: TaskQuery): Promise<TaskPage>;
  searchTasks(input: { projectId: string; archived: boolean; query: string }): Promise<string[]>;
  planText(taskId: string, runId: string): Promise<string>;
  gitStatus(projectId: string): Promise<GitStatus>;
  gitPatch(input: { projectId: string; path: string }): Promise<GitPatch>;
  continuationPreview(taskId: string): Promise<import('./continuation').ContinuationPreview>;
  estimateContext(request: { input: Omit<SubmitInput, 'prompt'>; modelMaxContext?: number }): Promise<import('./context').DraftContextEstimate>;
  resumeTask(input: { taskId: string; runId: string; version: string; goal: string; model?: string; thinking?: ThinkingMode; references?: FileReference[] }): Promise<string>;
  commandInput(input: { taskId: string; runId: string; commandId: string; text: string }): Promise<void>;
  commandStop(input: { taskId: string; runId: string; commandId: string }): Promise<void>;
  commandResize(input: { taskId: string; runId: string; commandId: string; cols: number; rows: number }): Promise<void>;
  commandOutput(input: { taskId: string; runId: string; commandId: string; offset?: number }): Promise<CommandOutputPage>;
  commandTail(input: { taskId: string; runId: string; commandId: string }): Promise<string>;
  changePatch(input: { taskId: string; runId?: string; path: string }): Promise<{ patch: string; version: string }>;
  saveSettings(settings: Settings): Promise<void>;
  models(): Promise<LocalModel[]>;
  loadModel(key: string): Promise<void>;
  unloadModel(instance: string): Promise<void>;
  addFollowup(input: { taskId: string; prompt: string; kind: 'queue' | 'steer'; references?: FileReference[] }): Promise<string>;
  steerFollowup(input: { taskId: string; runId: string; id: string }): Promise<void>;
  cancelFollowup(taskId: string, id: string): Promise<void>;
  runFollowup(taskId: string, id: string): Promise<string>;
  submit(input: SubmitInput): Promise<string>;
  searchFiles(input: { projectId: string; query: string }): Promise<{ paths: string[]; truncated: boolean }>;
  listDirectory(input: { projectId: string; path: string }): Promise<{ entries: { path: string; name: string; directory: boolean }[]; truncated: boolean }>;
  previewFile(input: { projectId: string; path: string; startLine?: number }): Promise<FilePage>;
  referenceFile(input: { projectId: string; path: string }): Promise<FileReference>;
  runChanges(taskId: string, runId: string): Promise<RunChangeView[]>;
  previewRollback(taskId: string, runId: string, path: string): Promise<RollbackPreview>;
  confirmRollback(token: string): Promise<void>;
  stop(taskId: string): Promise<void>;
  approve(taskId: string, approvalId: string, allow: boolean): Promise<void>;
  onUpdate(fn: (state: AppUpdate) => void): () => void;
  onDelta(fn: (data: StreamFrame) => void): () => void;
}
