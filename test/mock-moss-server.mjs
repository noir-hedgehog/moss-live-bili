import { WebSocketServer } from 'ws';
// MOCK_STRICT=1：模拟真实服务端——commentary 触发的音频 context 带空 turn_id/chunk_id；
// 回执缺字段或为空 → invalid_public_request；没有有效回执 → 2s 后停发，15s(可用 MOCK_TIMEOUT_MS 调小)后 playback_timeout。
const STRICT = process.env.MOCK_STRICT === '1';
const wss = new WebSocketServer({ port: 18999 });
wss.on('connection', (ws, req) => {
  console.log('MOCK conn auth=', req.headers.authorization ? 'present' : 'missing', req.url);
  let validAcks = 0, audioBytes = 0, taggedAudio = 0, videoPkts = 0, videoKeys = 0;
  const s = (action, data) => ws.send(JSON.stringify({ action, data }));
  ws.on('message', (m, bin) => {
    if (bin) {
      const b = Buffer.from(m);
      if (b[0] === 0x00) { audioBytes += b.length - 1; taggedAudio++; }
      else if (b[0] === 0x05 || b[0] === 0x06) { videoPkts++; if (b[9] & 1) videoKeys++; }
      else audioBytes += b.length;
      return;
    }
    const j = JSON.parse(m);
    if (/^playback\./.test(j.action)) {
      const need = j.action === 'playback.chunk.completed' ? ['run_id', 'turn_id', 'chunk_id'] : ['run_id', 'turn_id'];
      if (need.some((k) => !j[k])) { s('error', { type: 'error', error: { code: 'invalid_public_request', message: 'invalid or unsupported request' } }); console.log('MOCK invalid receipt', JSON.stringify(j)); return; }
      validAcks++;
    } if (j.action !== 'ping') console.log('MOCK <-', j.action, JSON.stringify(j).slice(0, 180));
    if (j.action === 'attach_session') s('session_attached', { session_id: 'sess_mock', memory_scope: 'session', delegation: 'none' });
    if (j.action === 'change_voice') s('voice_changed', { name: j.voice_name });
    if (j.action === 'session.update') s('session.updated', { error: '', tools: (j.session.tools||[]).map(t => t.name) });
    if (j.action === 'media.mode') console.log('MOCK media.mode', j.binary_protocol);
    if (j.action === 'media.configure') s('media.configured', { error: '', profile: 'standard', playback: j.playback || 'client', video: j.video ? { stream: { codec: (j.video.stream?.codecs||['vp8'])[0], fps: j.video.stream?.fps||10, bitrate_kbps: 800, keyframe_interval_ms: 2000, max_long_side: 960 } } : undefined, available: { video_codecs: ['vp9','vp8'] } });
    if (j.action === 'video.state') console.log('MOCK video.state', j.source, j.enabled);
    if (j.action === 'session.commentary.append') {
      s('session.commentary.appended', {});
      if (STRICT) {
        s('response.audio.started', { run_id: 'rc1' });
        for (let i = 0; i < 3; i++) { s('response.audio.context', { run_id: 'rc1', turn_id: '', chunk_id: '' }); ws.send(Buffer.alloc(9600 * 2)); }
        setTimeout(() => { if (!validAcks) { s('response.audio.stop', { run_id: 'rc1' }); s('response.interrupted', { run_id: 'rc1', reason: 'playback_timeout', text: '' }); console.log('MOCK playback_timeout'); } }, +process.env.MOCK_TIMEOUT_MS || 15000);
        return;
      }
      s('response.function_call_arguments.done', { call_id: 'c1', name: 'search_kb', arguments: '{"query":"开播时间"}' });
    }
    if (j.action === 'conversation.item.create') s('conversation.item.created', { item: { id: 'i1', type: 'function_call_output', call_id: j.item.call_id } });
    if (j.action === 'response.create') {
      s('response.audio.started', { run_id: 'r1', turn_id: 't1' });
      for (let i = 0; i < 3; i++) { s('response.audio.context', { run_id: 'r1', turn_id: 't1', chunk_id: 'k' + i }); ws.send(Buffer.alloc(9600 * 2)); }
      s('output.transcript.done', { text: '我们每周二四六晚上八点开播哦！', run_id: 'r1', turn_id: 't1' });
      s('response.audio.done', { run_id: 'r1', turn_id: 't1' });
      s('response.ended', { run_id: 'r1', turn_id: 't1', status: 'completed' });
    }
    if (j.action === 'playback.completed') setTimeout(() => console.log('MOCK uplink audio bytes', audioBytes, 'taggedAudio', taggedAudio, 'videoPkts', videoPkts, 'videoKeys', videoKeys), 10);
  });
});
