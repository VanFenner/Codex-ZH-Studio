import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, linkSync, mkdirSync, realpathSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { workspace } from './fixtures.mjs';
import { startupSignals, readStartup } from '../src/startup-ready.mjs';
import { createColdStart } from '../src/cold-start.mjs';
import { createDesktop } from '../src/desktop.mjs';
import { APPS, BUNDLE_ID } from '../src/constants.mjs';

const launch = 'Launching app packaged=true';
const window = '[window-manager] window ';
const frame = ' appearance=primary hostId=local webContentsId=1 windowId=1';
const loaded = window + 'main frame finished load' + frame;
const visible = window + 'ready-to-show' + frame;
const critical = '[startup] [3.021] Host startup critical-path phases completed startupElapsedMs=3222';
const connected = '[electron-message-handler] remote_connections.connection_state_changed appServerVersion=mock ' +
  'hostId=local rendererWebContentsId=1 rendererWindowAppearance=primary rendererWindowId=1 rendererWindowVisible=true state=connected';
const messages = [launch, visible, loaded, critical, connected];
const record = (at, msg, level = 'info') => new Date(at).toISOString() + ' ' + level + ' ' + msg + '\n';
const data = (start, rows = messages) => rows.map((msg,i) => record(start + i * 100, msg)).join('');
const name = (pid = '22', index = 0) => 'codex-desktop-12345678-1234-4321-89ab-123456789012-' + pid + '-t0-i1-001203-' + index + '.log';
function fixture(t, age = 9000) {
  const root = realpathSync(workspace(t));
  const start = Date.now() - age;
  const dir = join(root,new Date(start).toISOString().slice(0,10).replaceAll('-','/'));
  mkdirSync(dir,{recursive:true});
  const opts = {root, pid:'22', earliest:start-100, now:start+7000};
  return {root,dir,start,opts,file:join(dir,name())};
}

test('startup requires local primary show, load, host completion and connection on one window', () => {
  const start = Date.now() - 8000;
  const result = rows => startupSignals(data(start,rows),start-1,start+7000);
  assert.ok(result(messages));
  assert.ok(result([...messages,connected]),'duplicate success for one local window is harmless');
  assert.equal(result([...messages,connected.replace('WindowId=1','WindowId=2')]),null);
  assert.equal(result([...messages,connected.replace('state=connected','state=disconnected'),connected]),null);
  for (const item of messages) assert.equal(result(messages.filter(s=>s!==item)),null);
  for(const invalid of [connected.replace('local','durable'), connected.replace('primary','overlay'),
    connected.replace('WindowId=1','WindowId=2'), connected.replace('ContentsId=1','ContentsId=4'),
    connected.replace('Visible=true','Visible=false'), connected.replace('state=connected','state=connecting'),
    connected.replace('state=connected','previousState=connected'), 'other event ' + connected,
    connected + ' hostId=durable']) assert.equal(result([...messages.slice(0,-1),invalid]),null);
  assert.equal(result([...messages,connected.replace('state=connected','state=disconnected')]),null);
  assert.equal(result([...messages,connected.replace('connection_state_changed','manager_state_set')
    .replace('state=connected','nextState=connecting')]),null);
  assert.equal(result([...messages,visible.replace('windowId=1','windowId=9')]),null);
  assert.equal(result([...messages,window+'closed'+frame]),null);
  assert.equal(result([...messages,launch]),null);
  assert.equal(startupSignals(data(start),start+1,start+7000),null);
  assert.equal(startupSignals(data(start),start-10,start+399),null);
  assert.equal(startupSignals(data(start).trim(),start-10,start+7000),null);
});

test('an early window plus a shutdown or late bootstrap error can never authorize a quit', () => {
  const t=Date.now()-8000;
  for (const msg of ['Desktop bootstrap failed to start the main app', 'Connection for host ID local not found',
    '[app-server-host] App server utility exited code=0', '[app-server-host] failed reason=shutdown']) {
    assert.equal(startupSignals(data(t) + record(t+900,msg,'error'),t-1,t+1000),null);
  }
  assert.equal(startupSignals(data(t,[launch,visible,loaded]),t-1,t+3000),null);
});

test('only a unique fresh main PID log can contribute; no helper, partial, shared or unsafe file', async t => {
  const {dir,root,start,opts,file}=fixture(t);
  writeFileSync(join(dir,name('34')),data(start));
  writeFileSync(join(dir,name('22',1)),data(start));
  assert.equal(await readStartup(opts),null);
  writeFileSync(file,data(start));
  const proof=await readStartup(opts);
  assert.ok(proof);
  assert.doesNotMatch(proof,/mock|log|host|primary|local|\/|codex/);
  assert.equal(await readStartup({...opts,pid:'22-.*'}),null);
  assert.equal(await readStartup({...opts,earliest:start+10}),null);
  assert.ok(await readStartup({...opts,now:start+13000}));
  assert.equal(await readStartup({...opts,now:start+21000}),null);
  writeFileSync(file,data(start)+'x'.repeat(524288));
  assert.equal(await readStartup(opts),null);
  writeFileSync(file,data(start));
  chmodSync(file,0o666);
  assert.equal(await readStartup(opts),null);
  chmodSync(file,0o600);
  linkSync(file,join(root,'other'));
  assert.equal(await readStartup(opts),null);
  renameSync(file,join(root,'moved'));
  symlinkSync(join(root,'moved'),file);
  assert.equal(await readStartup(opts),null);
});

test('midnight rollover finds the same launch, rejects two matching starts and linked directories',async t=>{
  const {root}=fixture(t);
  const start=Date.UTC(2025,0,1,23,59,58);
  const yesterday=join(root,'2025','01','01'),today=join(root,'2025','01','02');
  mkdirSync(yesterday,{recursive:true});
  mkdirSync(today,{recursive:true});
  const opts={root,pid:'22',earliest:start-100,now:start+5000};
  writeFileSync(join(yesterday,name()),data(start));
  assert.ok(await readStartup(opts));
  writeFileSync(join(today,name()),data(start));
  assert.equal(await readStartup(opts),null);
  renameSync(today,join(root,'linked'));
  symlinkSync(join(root,'linked'),today);
  assert.equal(await readStartup(opts),null);
});

test('real adapters with fake OS calls wait past early frame, see stable local service and recheck before quit',async t=>{
  for(const mode of ['normal','slow','late','stalled','lost','cdp','changed','fail']) {
    const {root,file,start}=fixture(t, 26000);
    let clock=start-1000,app=null,locks=0,quits=0,opens=0;
    const path=[...APPS][0];
    function publish() {
      const age=clock-start;
      const connectAt = mode==='slow'?13100:mode==='late'?19800:5500;
      let log=data(start,age<3200?[launch,visible,loaded]:age<connectAt||mode==='stalled'?messages.slice(0,4):messages);
      if(mode==='fail')log+=record(start+900,'Desktop bootstrap failed to start the main app','error');
      if(mode==='lost' && locks)log+=record(clock,connected.replace('state=connected','state=disconnected'));
      writeFileSync(file,log);
    }
    const sleep=async ms=>{clock+=ms;publish()};
    const desktop=createDesktop({now:()=>clock,sleep,attempts:3,
      startupState: opts=>readStartup({...opts,root}),
      execute:async(bin,args)=>{
        if(bin.endsWith('/ps') && args.includes('-Aww'))return '1 /sbin/launchd\n'+(app?app+' '+path:'');
        if(bin.endsWith('/ps'))return process.getuid()+' 00:'+String(Math.floor((clock-start)/1000)).padStart(2,'0')+' '+path;
        if(bin.endsWith('/plutil'))return BUNDLE_ID;
        if(bin.endsWith('/codesign'))return '';
        if(bin.endsWith('/lsof')){
          if(mode==='cdp')return 'p123';
          throw {code:1,stdout:'',stderr:''};
        }
        if(bin.endsWith('/osascript')){
          assert.equal(locks,1);assert.equal(app,'22');
          assert.ok(clock-start>=(mode==='slow'?14100:6500) && clock-start<20000);
          quits++;app=null;return 'requested';
        }
        if(bin.endsWith('/open')){opens++;app='33';return '';}
        throw Error('unexpected command');
      }});
    const observe=createColdStart({desktop,now:()=>clock,sleep,acquire(){
      locks++;publish();if(mode==='changed')app='55';return ()=>locks--;
    }});
    await observe(null,()=>true);
    app='22';clock=start+1100;publish();
    await observe(null,()=>true);
    assert.equal(quits,Number(mode==='normal'||mode==='slow'),mode);
    assert.equal(opens,quits);
    assert.equal(locks,0);
  }
});

test('a complete line logged during directory enumeration is not a future event', async t=>{
  const {file,start,opts}=fixture(t);
  writeFileSync(file, data(start)+record(opts.now+3,'[startup] progress'));
  assert.equal(await readStartup(opts),null);
  assert.ok(await readStartup({...opts, clock:()=>opts.now+6}));
  assert.equal(await readStartup({...opts, clock:()=>opts.now+2}),null);
});

test('short writes can settle, without accepting a partial final line or authorizing shutdown', async t=>{
  const {file,start,opts}=fixture(t);
  for (const final of ['continued','shutdown','incomplete','replaced','truncated']) {
    const complete = data(start);
    writeFileSync(file,complete.trimEnd());
    let retries=0;
    const sample=await readStartup({...opts, pause:async()=>{
      retries++;
      if (final==='continued') writeFileSync(file,complete);
      if (final==='replaced') {
        renameSync(file,file+'.moved');
        writeFileSync(file,complete);
      }
      if (final==='truncated') writeFileSync(file,'');
      if (final==='shutdown') writeFileSync(file,complete+record(opts.now,'App server utility exited','warning'));
    }});
    assert.ok(retries>=1 && retries<=2);
    assert.equal(!!sample,final==='continued');
  }
});

test('process check latency cannot consume the entire eleventh second of the 12s safety window',async t=>{
  const {file,root,start}=fixture(t);
  const path=[...APPS][0];
  writeFileSync(file,data(start));
  let time=start+11030;
  const desktop=createDesktop({now:()=>time,startupState:p=>readStartup({...p,root}),execute:async()=>{
    time+=8;
    return process.getuid()+' 00:11 '+path;
  }});
  assert.ok(await desktop.readiness({pid:'22',path},start-9000));
});

test('only a launch already being tracked can finish after 12s, never at or beyond 20s', async t => {
  workspace(t);
  const path = [...APPS][0];
  let age = 12;
  const desktop = createDesktop({
    execute: async () => process.getuid() + ' 00:' + age + ' ' + path,
    startupState: async () => 'ready'
  });
  const probe = tracking => desktop.readiness({pid:'22',path}, Date.now()-30000, tracking);
  await assert.rejects(probe(false),e=>e.code==='changed');
  assert.equal(await probe(true),'ready');
  age = 19;
  assert.equal(await probe(true),'ready');
  age = 20;
  await assert.rejects(probe(true),e=>e.code==='changed');
});
