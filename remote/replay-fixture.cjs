// Generate the actual persisted Hub sequence when another client joins mid-reply.
const { env, Bridge, assert, path, root, fs } = require('../tests/harness.cjs');
const { once } = require('node:events');
(async () => {
  let proceed, started;
  const began = new Promise(r => { started = r; }), gate = new Promise(r => { proceed = r; });
  const e = env();
  class TestBridge extends Bridge {
    async submit() {
      this.emit('event', {name:'agent:response-chunk',payload:{blocks:[{type:'text',text:'First part. '}]}});
      started(); await gate;
      this.emit('event', {name:'agent:response-chunk',payload:{blocks:[{type:'text',text:'Final part.'}]}});
      this.emit('event', {name:'agent:response-done',payload:{response:'First part. Final part.'}});
      return {stopReason:'done'};
    }
  }
  const hub = e.hub().startHub({host:'127.0.0.1',port:0,webRoot:path.join(root,'web'),makeBridge:o=>new TestBridge(o)});
  await once(hub.server,'listening'); const base = `http://127.0.0.1:${hub.server.address().port}`;
  let reader;
  function framesFrom(stream) {
    const decoder = new TextDecoder(); let buffer = '';
    return async function through(marker) {
      const frames = [];
      for (;;) {
        const i = buffer.indexOf('\n');
        if (i < 0) {
          const next = await stream.read();
          if (next.done) throw Error('missing '+marker);
          buffer += decoder.decode(next.value, {stream:true}); continue;
        }
        const line = buffer.slice(0,i); buffer = buffer.slice(i+1);
        if (!line.startsWith('data: ')) continue;
        const frame = JSON.parse(line.slice(6)); frames.push(frame);
        if (frame.meta.name === marker) return frames;
      }
    };
  }
  try {
    const sid = (await (await fetch(base+'/sessions',{method:'POST',body:JSON.stringify({cwd:e.dir})})).json()).instanceId;
    await fetch(base+`/${sid}/submit`,{method:'POST',body:JSON.stringify({query:'question'})}); await began;
    reader=(await fetch(base+`/events?subs=${sid}:all`,{signal:AbortSignal.timeout(10000)})).body.getReader();
    const joined = framesFrom(reader), prefix = await joined('hub:replay-done');
    assert(prefix.at(-1)?.payload?.activity === true, 'the Hub marks live activity independently of the replay contents');
    assert(prefix.some(f=>f.meta.name==='agent:response-segment' && f.payload.text==='First part. '), 'missing stored prefix');
    proceed(); const tail = await joined('agent:processing-done'); await reader.cancel();
    assert(tail.some(f=>f.meta.name==='agent:response-chunk' && f.payload.blocks?.some(b=>b.text==='Final part.')), 'missing live tail on original connection');
    console.log('JOIN '+JSON.stringify([...prefix,...tail]));
    reader=(await fetch(base+`/events?subs=${sid}:all`,{signal:AbortSignal.timeout(10000)})).body.getReader();
    const frames=await framesFrom(reader)('hub:replay-done');
    const parts=frames.filter(d=>['agent:response-segment','agent:response-done'].includes(d.meta.name));
    assert(parts.length===3 && parts[0].payload.text==='First part. ' && parts[2].payload.text==='Final part.','unexpected Hub replay order');
    console.log('REPLAY '+JSON.stringify(frames));
  } finally { proceed(); await reader?.cancel(); await hub.shutdown(); fs.rmSync(e.dir,{recursive:true,force:true}); }
})().catch(e=>{console.error(e);process.exitCode=1;});
