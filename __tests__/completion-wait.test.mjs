import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtempSync,rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {BridgeStore} from '../store.mjs';

const cli=fileURLToPath(new URL('../cli.mjs',import.meta.url));
function setup(t) {
  const cwd=mkdtempSync(path.join(os.tmpdir(),'bridge-completion-'));
  const db=path.join(cwd,'queue.db');
  const store=new BridgeStore(db);
  t.after(()=>{store.close();rmSync(cwd,{recursive:true,force:true});});
  function wait(id,as='claude-code',timeout=5000) {
    return new Promise((resolve,reject)=>{
      const child=spawn(process.execPath,[cli,'wait',id,'--as',as,'--db',db,'--timeout-ms',String(timeout)],{windowsHide:true});
      let stdout='',stderr='';
      child.stdout.on('data',data=>stdout+=data);
      child.stderr.on('data',data=>stderr+=data);
      child.on('error',reject);
      child.on('close',code=>{
        try {resolve({code,event:stdout?JSON.parse(stdout):null,stderr});}
        catch(error){reject(error);}
      });
    });
  }
  function send(message_id,overrides={}) {
    return store.sendTask({message_id,task_id:message_id,sender:'claude-code',recipient:'codex',cwd,
      goal:'complete '+message_id,acceptance:['verified'],...overrides});
  }
  return {store,wait,send};
}

test('a persisted result wakes the waiter and unlocks the next stage without ACK',async t=>{
  const {store,wait,send}=setup(t);
  send('first');
  send('next',{recipient:'gemini',depends_on:['first']});
  const claim=store.claimTask('codex','runner:test');
  const pending=wait('first');
  await sleep(600);
  assert.equal(store.claimTask('gemini','runner:next'),null);
  store.finishTask('first',{claim,outcome:'result',reply:{status:'done',acceptance:[{criterion:'verified',result:'pass',evidence:'check'}]}});
  const result=await pending;
  assert.equal(result.code,0,result.stderr);
  assert.equal(result.event.event,'completed');
  assert.equal(result.event.reply.reply_to,'first');
  assert.equal(store.get(result.event.reply.message_id).delivered_at,null);
  assert.equal(store.claimTask('gemini','runner:next').message_id,'next');
  assert.notEqual((await wait('first','gemini',0)).code,0);
  store.ackReplies('claude-code',[result.event.reply.message_id]);
  assert.equal((await wait('first','claude-code',0)).event.event,'acknowledged');
});

test('an overdue live attempt is diagnosed without replaying it or unlocking dependencies',async t=>{
  const {store,wait,send}=setup(t);
  send('running');
  send('next',{recipient:'gemini',depends_on:['running']});
  const claim=store.claimTask('codex','runner:test');
  const result=await wait('running','claude-code',60);
  assert.equal(result.event?.event,'timeout',result.stderr);
  assert.equal(result.event.diagnosis,'runner_heartbeat_present');
  assert.equal(store.get('running').attempt,claim.attempt);
  assert.equal(store.get('running').status,'working');
  assert.equal(store.claimTask('gemini','runner:next'),null);
});

test('a question returns promptly and other queued work can still be claimed',async t=>{
  const {store,wait,send}=setup(t);
  send('question');
  send('independent',{recipient:'gemini'});
  const claim=store.claimTask('codex','manual:codex');
  store.finishTask('question',{claim,outcome:'question',reply:{status:'question',question:'Which input?'}});
  const result=await wait('question','claude-code',0);
  assert.equal(result.event?.event,'attention',result.stderr);
  assert.equal(result.event.reply.question,'Which input?');
  assert.equal(store.claimTask('gemini','runner:next').message_id,'independent');
});

test('a claimed task without a recent heartbeat is diagnosed without releasing its claim',async t=>{
  const {store,wait,send}=setup(t);
  send('interrupted');
  store.claimTask('codex','runner:test');
  store.db.prepare('UPDATE messages SET heartbeat_at=? WHERE message_id=?').run('2000-01-01T00:00:00.000Z','interrupted');
  const result=await wait('interrupted','claude-code',0);
  assert.equal(result.event?.diagnosis,'runner_heartbeat_missing_or_stale',result.stderr);
  assert.equal(store.get('interrupted').claimed_by,'runner:test');
});

test('a chain waits for review and returns its final acceptance',async t=>{
  const {store,wait,send}=setup(t);
  send('reviewed',{chain:{review:true}});
  const build=store.claimTask('codex','runner:build');
  const acceptance=[{criterion:'verified',result:'pass',evidence:'check'}];
  store.finishTask('reviewed',{claim:build,outcome:'result',reply:{status:'done',acceptance}});
  const pending=await wait('reviewed','claude-code',0);
  assert.equal(pending.event?.event,'timeout',pending.stderr);
  assert.equal(pending.event.recipient,'claude-code');
  const review=store.claimTask('claude-code','runner:review');
  store.finishTask(review.message_id,{claim:review,outcome:'result',
    reply:{status:'done',verdict:'pass',summary:'ok',criteria:acceptance,findings:[],
      boundary_review:{paths:'unchanged',exec:'unchanged',auth_permissions:'unchanged',notes:''}}});
  const final=await wait('reviewed','claude-code',0);
  assert.equal(final.event?.event,'completed',final.stderr);
  assert.equal(final.event.reply.message_id,'reviewed:final');
});
