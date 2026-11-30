import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { emptySession, rememberView, selectionSchema, viewKey, viewSchema, type SessionState, type SessionView } from '../shared/session';

/** 界面会话草稿独立于任务库存储，输入与滚动均走异步原子落盘，仅关闭时同步刷新。 */
export class SessionStore {
  private state = emptySession();
  private timer?: ReturnType<typeof setTimeout>;
  private pending: { resolve: () => void; reject: (error: Error) => void }[] = [];
  private writeSeq = 0;
  private writing: Promise<void> = Promise.resolve();
  warning?: string;
  constructor(private file: string) {
    if (!fs.existsSync(file)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(file,'utf8'));
      if(raw.version !== 1) throw new Error('unknown version');
      this.state.selected = selectionSchema.parse(raw.selected);
      for(const value of Object.values(raw.views || {})) {
        const parsed = viewSchema.safeParse(value);
        if(parsed.success) this.state.views[viewKey(parsed.data.projectId,parsed.data.taskId)] = parsed.data;
        else this.warning = '部分草稿记录损坏，已跳过；原文件已备份。';
      }
      for(const [projectId,taskId] of Object.entries(raw.projectTasks || {})) {
        const parsed=selectionSchema.safeParse({projectId,taskId});
        if(parsed.success && projectId) this.state.projectTasks[projectId]=parsed.data.taskId;
      }
    } catch { this.state=emptySession();this.warning='会话记录无法读取，已保留原文件副本；任务历史不受影响。'; }
    if(this.warning) { try { fs.copyFileSync(file,`${file}.unreadable-${Date.now()}.bak`,fs.constants.COPYFILE_EXCL); } catch {} }
  }
  selectedTaskId() { return this.state.selected.taskId; }
  read(): { state: SessionState; warning?: string } { return { state:structuredClone(this.state), warning:this.warning }; }
  update(view: SessionView) { rememberView(this.state,viewSchema.parse(view)); }
  save(view: SessionView): Promise<void> {
    this.update(view);
    const promise = new Promise<void>((resolve,reject)=>this.pending.push({resolve,reject}));
    if(!this.timer)this.timer=setTimeout(()=>{ void this.flushAsync(); },200);
    return promise;
  }
  private flushAsync(): Promise<void> {
    clearTimeout(this.timer); this.timer = undefined;
    const seq = ++this.writeSeq;
    const pending = this.pending.splice(0);
    const payload = JSON.stringify(this.state);
    const run = this.writing.catch(() => {}).then(async () => {
      if (seq !== this.writeSeq) { pending.forEach(p => p.resolve()); return; }
      const temp = `${this.file}.${process.pid}.${seq}.tmp`;
      try {
        await fsp.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
        await fsp.writeFile(temp, payload, { encoding: 'utf8', mode: 0o600, flag: 'w' });
        await fsp.chmod(temp, 0o600);
        // 若写入期间发生了更新的同步或异步落盘，放弃覆盖以防旧草稿回写。
        if (seq !== this.writeSeq) {
          await fsp.rm(temp, { force: true }).catch(() => {});
          pending.forEach(p => p.resolve());
          return;
        }
        await fsp.rename(temp, this.file);
        pending.forEach(p => p.resolve());
      } catch {
        await fsp.rm(temp, { force: true }).catch(() => {});
        const error = new Error('草稿保存失败，请检查数据目录权限和磁盘空间；当前输入仍保留在窗口中');
        pending.forEach(p => p.reject(error));
      }
    });
    this.writing = run;
    return run;
  }
  flush() {
    clearTimeout(this.timer);this.timer=undefined;
    this.writeSeq++;
    const pending=this.pending.splice(0),temp=this.file+'.tmp';
    try {
      fs.mkdirSync(path.dirname(this.file),{recursive:true,mode:0o700});
      const fd=fs.openSync(temp,'w',0o600);
      try{fs.fchmodSync(fd,0o600);fs.writeFileSync(fd,JSON.stringify(this.state));fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
      fs.renameSync(temp,this.file);pending.forEach(p=>p.resolve());
    }catch{
      try { fs.rmSync(temp, { force: true }); } catch {}
      const error=new Error('草稿保存失败，请检查数据目录权限和磁盘空间；当前输入仍保留在窗口中');pending.forEach(p=>p.reject(error));throw error;
    }
  }
}
