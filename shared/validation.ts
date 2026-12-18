import { z } from 'zod';
export const settingsSchema = z.object({
  provider: z.enum(['lmstudio', 'ollama']).default('lmstudio'),
  lmStudioReasoning: z.enum(['auto', 'off']).default('auto'),
  baseUrl: z.string().url().refine(value => {
    const u = new URL(value);
    return ['http:', 'https:'].includes(u.protocol) && !u.username && !u.password && !u.search && !u.hash && (u.pathname === '/' || u.pathname === '');
  }, '服务地址应为 http(s)://主机:端口，不包含 /v1 或账号密码'),
  token: z.string().max(4096), model: z.string().max(300),
  temperature: z.number().min(0).max(2), contextLength: z.number().int().min(4096).max(262144),
  maxTokens: z.number().int().min(128).max(16384), maxSteps: z.number().int().min(1).max(100),
  commandTimeout: z.number().int().min(1).max(600),
}).strict().refine(s => s.maxTokens < s.contextLength / 2, '最大输出须小于上下文长度的一半');
export const referenceSchema = z.object({ projectId: z.string().uuid(), path: z.string().min(1).max(1024), startLine: z.number().int().min(1), endLine: z.number().int().min(1), version: z.string().regex(/^[a-f0-9]{64}$/), scope: z.enum(['file','lines']).optional() }).strict().refine(r => r.endLine >= r.startLine && (r.scope === 'file' ? r.startLine === 1 : r.endLine - r.startLine < 400), '引用范围无效：整文件须从第 1 行开始，行范围最多 400 行');
export const gitReviewSchema = z.object({ path: z.string().min(1).max(1024), version: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
export const taskAttachmentSchema = z.object({ sourceRunId: z.string().uuid(), file: z.string().min(1).max(1024).optional(), offset: z.number().int().min(0).default(0) }).strict();
export const thinkingSchema = z.enum(['auto', 'on', 'off']);
export const taskProjectSchema = z.union([z.string().uuid(), z.literal('')]);
export const maxPromptLength = 16000;
export const taskPromptSchema = z.string().trim().min(1).max(maxPromptLength);
const submissionFields = z.object({ thinking: thinkingSchema.optional(), projectId: taskProjectSchema, prompt: taskPromptSchema, taskId: z.string().uuid().optional(), model: z.string().min(1).max(300).optional(), mode: z.enum(['execute', 'plan', 'review']).default('execute'), references: z.array(referenceSchema).max(8).default([]), planRunId: z.string().uuid().optional(), reviewRunId: z.string().uuid().optional(), gitReview: gitReviewSchema.optional(), continuation: z.object({ runId: z.string().uuid(), version: z.string().regex(/^[a-f0-9]{64}$/) }).strict().optional() }).strict();
const hasValidProject = (input: Omit<z.infer<typeof submissionFields>, 'prompt'>) => !!input.projectId ||
  (input.mode === 'execute' && !input.references.length && !input.planRunId && !input.reviewRunId && !input.gitReview && !input.continuation);
const projectRequired = '请选择项目后再使用文件引用、计划、审查或项目续接';
export const submitSchema = submissionFields.refine(hasValidProject, projectRequired);
export const estimateContextSchema = z.object({
  input: submissionFields.omit({ prompt: true }).refine(hasValidProject, projectRequired),
  modelMaxContext: z.number().int().positive().safe().optional(),
}).strict();
