import test from 'node:test'
import assert from 'node:assert/strict'
import { jobAvailableActions, JobControls, jobConfirmation, createJobOperationGate, Badge, Modal, setDisabled } from '../dashboard/components.js'

test('job controls match backend eligibility and never offer deletion for active or resumable tasks',()=>{
  const matrix={queued:['pause','terminate'],running:['pause','terminate'],pausing:['terminate'],paused:['resume','terminate'],interrupted:['resume','terminate'],blocked:['resume','terminate'],terminating:[],terminated:['delete'],success:['delete'],partial:['delete'],failed:['retry','delete'],unknown:[],constructor:[]}
  for(const [status,expected] of Object.entries(matrix)) {
    assert.deepEqual(jobAvailableActions(status),expected)
    const html=JobControls({job_id:'job"<script>',status,params:{}},true)
    assert.equal((html.match(/ disabled/g)||[]).length,expected.length)
    assert.ok(!html.includes('<script>'))
  }
  assert.doesNotMatch(JobControls({job_id:'legacy',status:'failed',params:null}), /重新采集/)
  for(const state of ['pausing','paused','terminating','terminated']) assert.ok(!Badge(state).includes('状态待核对'))
  const copy=jobAvailableActions('running');copy.push('delete');assert.deepEqual(jobAvailableActions('running'),['pause','terminate'])
})

test('job-wide gate survives rerenders, rejects duplicate operations and unlocks once',()=>{
  const gate=createJobOperationGate(),release=gate.enter('job-1')
  assert.equal(gate.enter('job-1'),null)
  assert.match(JobControls({job_id:'job-1',status:'running'},gate.has('job-1')),/disabled/)
  assert.equal(typeof gate.enter('job-2'),'function')
  release();release();assert.equal(gate.has('job-1'),false)
  assert.equal(typeof gate.enter('job-1'),'function')
})

test('destructive confirmation names exact task and preserves collected records explicitly',()=>{
  const job={job_id:'full-task-id',target:'测试关键词'}
  const deleted=jobConfirmation(job,'delete'),stopped=jobConfirmation(job,'terminate')
  assert.match(deleted.description,/full-task-id/);assert.match(deleted.description,/测试关键词/)
  assert.match(deleted.description,/作品、评论与报告保留/)
  assert.match(stopped.description,/不能恢复/);assert.match(stopped.description,/当前请求/)
  assert.throws(()=>jobConfirmation(job,'pause'))
})

test('modal busy cleanup does not enable business-disabled or newly rendered controls',()=>{
  const button=disabled=>({disabled,setAttribute(){},removeAttribute(){}})
  const enabled=button(false),disabled=button(true),replacement=button(true)
  let buttons=[enabled,disabled]
  const dialog={querySelector:()=>null,setAttribute(){},querySelectorAll:()=>buttons,addEventListener(){},removeEventListener(){},close(){}}
  const modal=Modal(dialog)
  modal.setBusy(true);assert.equal(enabled.disabled,true);assert.equal(disabled.disabled,true)
  setDisabled(enabled,true)
  buttons=[replacement]
  modal.setBusy(false)
  assert.equal(enabled.disabled,true);assert.equal(disabled.disabled,true);assert.equal(replacement.disabled,true)
})

test('external task deletion is missing data, not a failed health check; genuine failures still propagate',async()=>{
  const {readJobOrMissing}=await import('../dashboard/components.js')
  const calls=[]
  assert.equal(await readJobOrMissing(async path=>{calls.push(path);throw Object.assign(Error('deleted'),{status:404})},'task-1'),null)
  assert.deepEqual(calls,['/jobs/task-1'])
  const failure=Object.assign(Error('connection failed'),{status:502})
  await assert.rejects(()=>readJobOrMissing(async()=>{throw failure},'task-1'),error=>error===failure)
  const job={job_id:'task-1',status:'paused'}
  assert.equal(await readJobOrMissing(async()=>job,'task-1'),job)
})

test('manual pause and termination are control states; timestamps do not imply completion',async()=>{
  const {jobTimePoint,isJobControlCode}=await import('../dashboard/components.js')
  const {explainCode}=await import('../dashboard/report-view.js')
  const finished_at='2026-11-18T08:00:00Z'
  assert.equal(jobTimePoint({status:'paused',finished_at}).label,'暂停于')
  assert.equal(jobTimePoint({status:'interrupted',finished_at}).label,'中断于')
  for(const status of ['pausing','terminating','running','queued']) assert.notEqual(jobTimePoint({status,finished_at}).label,'结束')
  for(const status of ['success','partial','failed','terminated']) assert.equal(jobTimePoint({status,finished_at}).label,'结束')
  for(const code of ['paused','pausing','terminated','terminating']) { assert.equal(isJobControlCode(code),true);assert.ok(!explainCode(code).includes('需要核对')) }
  assert.equal(isJobControlCode('request_failed'),false)
})

test('frozen numeric item keys remain visible before collection and control flags are explained',async()=>{
  const {taskItemWorkId}=await import('../dashboard/components.js')
  const {explainCode}=await import('../dashboard/report-view.js')
  assert.equal(taskItemWorkId({item_key:'12345022',work_id:null}),'12345022')
  assert.equal(taskItemWorkId({item_key:'input:0'}),'尚无作品 ID')
  assert.equal(taskItemWorkId({item_key:'12345022',work_id:'98765432'}),'98765432')
  assert.equal(taskItemWorkId({item_key:'<script>'}),'尚无作品 ID')
  assert.match(explainCode('job_terminated'),/按请求终止/)
  assert.match(explainCode('job_paused'),/等待恢复/)
})
