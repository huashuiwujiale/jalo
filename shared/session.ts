import { z } from 'zod';
import { referenceSchema, gitReviewSchema, thinkingSchema } from './validation';
import type { Project, Task, TaskSummary } from './types';
const id = z.union([z.string().uuid(), z.literal('')]);
export const selectionSchema = z.object({ projectId: id, taskId: id }).strict();
export const scrollSchema = z.object({ top: z.number().finite().min(0).max(1e9), follow: z.boolean(), anchor: z.string().max(200).optional(), offset: z.number().finite().min(-1e7).max(1e7).optional(), expanded: z.array(z.string().max(200)).max(600) }).strict();
export const maxDraftLength = 100000;
const gitReviewDraftSchema = gitReviewSchema.extend({ template: z.string().max(10000).optional() });
export const viewSchema = selectionSchema.extend({ thinking: thinkingSchema.optional(), prompt: z.string().max(maxDraftLength), mode: z.enum(['execute','plan','review']), model: z.string().max(300).optional(), references: z.array(referenceSchema).max(8), gitReview: gitReviewDraftSchema.optional(), runId: id, tab: z.enum(['changes','terminal']), scroll: scrollSchema }).strict();
export type SessionView = z.infer<typeof viewSchema>;
export interface SessionState { version: 1; selected: z.infer<typeof selectionSchema>; projectTasks: Record<string,string>; views: Record<string,SessionView> }
export const emptySession = (): SessionState => ({ version:1, selected:{projectId:'',taskId:''}, projectTasks:{}, views:{} });
export const viewKey = (projectId: string, taskId: string) => `${projectId}:${taskId || 'new'}`;
export const maxSessionViews = 200;
export function emptyView(projectId: string, taskId = ''): SessionView { return { projectId, taskId, prompt:'', mode:'execute', references:[], runId:'', tab:'changes', scroll:{top:0,follow:true,expanded:[]} }; }
export function rememberView(state: SessionState, view: SessionView) {
  const key = viewKey(view.projectId, view.taskId);
  // 刷新访问顺序，超过上限时优先淘汰无草稿、无引用的最旧视图。
  delete state.views[key];
  state.views[key] = structuredClone(view);
  const keys = Object.keys(state.views);
  if (keys.length > maxSessionViews) {
    let excess = keys.length - maxSessionViews;
    for (const candidate of keys) {
      if (excess <= 0 || candidate === key) break;
      const entry = state.views[candidate];
      if (!entry.prompt && !entry.references.length && !entry.gitReview) { delete state.views[candidate]; excess--; }
    }
    if (excess > 0) {
      for (const candidate of Object.keys(state.views)) {
        if (excess <= 0 || candidate === key) break;
        delete state.views[candidate]; excess--;
      }
    }
  }
  state.selected = { projectId:view.projectId, taskId:view.taskId };
  state.projectTasks[view.projectId] = view.taskId;
}
export function restoreView(state: SessionState, snapshot: { projects: Project[]; tasks: (TaskSummary | Task)[] }, selection = state.selected): SessionView {
  const projectId = !selection.projectId || snapshot.projects.some(p=>p.id===selection.projectId) ? selection.projectId : snapshot.projects[0]?.id || '';
  const preferred = projectId === selection.projectId ? selection.taskId : state.projectTasks[projectId] || '';
  const task = snapshot.tasks.find(t=>t.id===preferred && t.projectId===projectId);
  const view = structuredClone(state.views[viewKey(projectId,task?.id || '')] || emptyView(projectId,task?.id));
  // Missing means a legacy draft; an explicit empty string follows the default model.
  if (view.model === undefined && task?.model) view.model = task.model;
  const runIds = task && ('runIds' in task ? task.runIds : task.runs?.map(run => run.id));
  if(view.runId && !runIds?.includes(view.runId)) view.runId = '';
  return view;
}
