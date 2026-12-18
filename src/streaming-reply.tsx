import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Code2, LoaderCircle } from 'lucide-react';
import type { Api, StreamFrame, StreamState } from '../shared/types';
import { Markdown } from './markdown';
import { StreamPublisher } from './stream-publisher';

const liveMarkdownLimit = 12000;

export class StreamAccumulator {
  state: StreamState;
  constructor(taskId: string, runId: string) { this.state = { taskId, runId, version: 0, text: '', ended: true }; }
  seed(state?: StreamState) {
    if (!state || state.taskId !== this.state.taskId || state.runId !== this.state.runId || state.version < this.state.version) return false;
    this.state = state; return true;
  }
  apply(frame: StreamFrame): 'changed' | 'ignored' | 'gap' {
    if (frame.taskId !== this.state.taskId || frame.runId !== this.state.runId || frame.version <= this.state.version) return 'ignored';
    if (frame.kind === 'append' && (this.state.ended || frame.offset !== this.state.text.length)) return 'gap';
    this.state = { taskId: frame.taskId, runId: frame.runId, version: frame.version, ended: frame.kind === 'end',
      text: frame.kind === 'append' ? this.state.text + frame.text : '' };
    return 'changed';
  }
}

/** Keep live Markdown work bounded. Timeline rows render the full saved reply. */
export const StreamingReply = React.memo(function StreamingReply({ api, taskId, runId, initial, onContent }: { api: Api; taskId: string; runId: string; initial?: StreamState; onContent: () => void }) {
  const accumulator = useRef(new StreamAccumulator(taskId, runId));
  const [state, setState] = useState(() => { accumulator.current.seed(initial); return accumulator.current.state; });
  const onChange = useRef(onContent); onChange.current = onContent;
  const publisher = useRef<StreamPublisher | undefined>(undefined);
  useEffect(() => {
    let disposed = false, recovering = false;
    const updates = new StreamPublisher(setState); publisher.current = updates;
    const schedule = () => updates.update(accumulator.current.state);
    const off = api.onDelta(value => {
      const result = accumulator.current.apply(value);
      if (result === 'changed') schedule();
      if (result === 'gap' && !recovering) {
        recovering = true;
        void api.taskDetail(taskId).then(detail => { if (!disposed && accumulator.current.seed(detail.stream)) schedule(); }).catch(() => {}).finally(() => { recovering = false; });
      }
    });
    return () => { disposed = true; off(); updates.dispose(); publisher.current = undefined; };
  }, [api, taskId, runId]);
  useEffect(() => { if (accumulator.current.seed(initial)) publisher.current?.update(accumulator.current.state); }, [initial]);
  useLayoutEffect(() => { onChange.current(); }, [state.text, state.ended]);
  if (state.ended || !state.text) return null;
  const plain = state.text.length > liveMarkdownLimit;
  return <article className="message assistant streaming-reply">
    <div className="message-author">
      <span className="avatar assistant-avatar"><Code2 size={15}/></span>
      <strong>Jalo</strong><LoaderCircle className="spin" size={13}/>
      {plain && <span className="status-tag">生成后显示 Markdown 格式</span>}
    </div>
    <div className="message-text">
      {plain ? <span className="streaming-plain">{state.text}</span> : <Markdown text={state.text}/>}
      <span className="cursor"/>
    </div>
  </article>;
});
