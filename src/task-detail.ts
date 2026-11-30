import { useEffect, useRef, useState } from 'react';
import type { Api, TaskDetail, TaskSummary } from '../shared/types';

/** 同一时刻只保留一个在途详情请求，避免后台任务噪音与过期任务响应覆盖当前视图。 */
export class DetailLoader {
  value?: TaskDetail;
  error?: string;
  loading = false;
  private selected?: TaskSummary;
  private generation = 0;
  private lastLoadedAt = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private latestApi?: Pick<Api, 'taskDetail'>;
  get taskId() { return this.selected?.id; }
  constructor(private changed: () => void, private throttleMs = 0) {}
  update(selected: TaskSummary | undefined, api: Pick<Api, 'taskDetail'>) {
    if (selected?.id !== this.selected?.id) {
      this.generation++; this.value = undefined; this.error = undefined; this.loading = false; this.lastLoadedAt = 0;
      clearTimeout(this.timer); this.timer = undefined;
    }
    this.selected = selected; this.latestApi = api;
    if (!selected || this.loading || this.error || (this.value && this.value.revision >= selected.revision)) return;
    const elapsed = Date.now() - this.lastLoadedAt;
    const throttleRunning = this.throttleMs > 0 && this.value?.id === selected.id && this.value.status === 'running' && selected.status === 'running';
    // 任务持续运行期间按节流窗口合并高频 revision 推送；状态切换或结束时取消延迟并立即刷新。
    if (throttleRunning && elapsed < this.throttleMs) {
      this.timer ??= setTimeout(() => {
        this.timer = undefined;
        if (this.selected && !this.loading && !this.error && (!this.value || this.value.revision < this.selected.revision)) void this.load(this.latestApi!);
      }, this.throttleMs - elapsed);
      return;
    }
    clearTimeout(this.timer); this.timer = undefined;
    void this.load(api);
  }
  retry(api: Pick<Api, 'taskDetail'>) {
    this.error = undefined; clearTimeout(this.timer); this.timer = undefined;
    if (!this.loading && this.selected) void this.load(api);
  }
  private async load(api: Pick<Api, 'taskDetail'>) {
    const generation = this.generation, id = this.selected!.id;
    this.loading = true; this.changed();
    try {
      do {
        const value = await api.taskDetail(id);
        if (generation !== this.generation) return;
        if (value.id !== id) throw new Error('任务详情与所选任务不匹配');
        if (!this.value || value.revision >= this.value.revision) { this.value = value; this.lastLoadedAt = Date.now(); this.changed(); }
        if (this.throttleMs > 0 && this.value?.status === 'running' && this.selected?.status === 'running') break;
      } while (this.selected && this.value!.revision < this.selected.revision);
    } catch (error) {
      if (generation === this.generation) this.error = error instanceof Error ? error.message : String(error);
    } finally {
      if (generation === this.generation) {
        this.loading = false;
        if (this.throttleMs > 0 && this.selected && !this.error && this.value && this.value.revision < this.selected.revision && !this.timer) {
          const delay = this.value.status === 'running' && this.selected.status === 'running' ? this.throttleMs : 0;
          this.timer = setTimeout(() => {
            this.timer = undefined;
            if (this.selected && !this.loading && !this.error && (!this.value || this.value.revision < this.selected.revision)) void this.load(this.latestApi || api);
          }, delay);
        }
        this.changed();
      }
    }
  }
  dispose() { clearTimeout(this.timer); this.timer = undefined; this.generation++; this.selected = undefined; this.loading = false; this.value = undefined; }
}
export function useTaskDetail(summary: TaskSummary | undefined, api: Api) {
  const [, refresh] = useState(0), loader = useRef<DetailLoader | null>(null);
  loader.current ??= new DetailLoader(() => refresh(n => n + 1), 250);
  useEffect(() => { loader.current!.update(summary, api); }, [summary?.id, summary?.revision]);
  useEffect(() => () => loader.current!.dispose(), []);
  const current = loader.current, value = current.value?.id === summary?.id ? current.value : undefined;
  const error = current.taskId === summary?.id ? current.error : undefined;
  return { task: value, loading: (current.taskId === summary?.id && current.loading) || (!!summary && !value && !error), error, retry: () => current.retry(api) };
}
