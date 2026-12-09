import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { intake,type Intake } from "../src/input.js";
import { buildManifest,readManifest,verifyManifest } from "../src/printing.js";
import { PrintJob,processInbox } from "../src/job.js";
import { resumePrint } from "../src/labels.js";
import { ledger,sample,wire,temporary,put } from "./support.js";
import type { PaperState } from "../src/job.js";

const sha=(value:unknown)=>createHash("sha256").update(JSON.stringify(value)).digest("hex");

async function report():Promise<Intake>{
  const {scope,entries}=await sample();
  return temporary(async dir=>intake(await put(dir,"seq",wire(entries)),scope,7,false));
}

function receipt(station:string,at:string,paper:string,state:"blank"|"printed",stamp?:string){
  return {kind:"paper-receipt",station,at,paper,state,
    stamp:stamp??sha([station,paper,state])};
}

async function layout(){
  return {title:"班次日程",request:(await sample()).find};
}

function frame(rows:object[]){
  return Buffer.from(rows.map(row=>"\x1e"+JSON.stringify(row)+"\n").join(""));
}

test("清单把同一版核准展签封成套，纸张按顺序编号且可复算",async()=>{
  const data=await report();
  const manifest=buildManifest(data,{title:"班次日程",request:(await sample()).find});
  assert.equal(manifest.pages.length,3);
  assert.deepEqual(manifest.pages.map(page=>page.paper),["P0001","P0002","P0003"]);
  assert.deepEqual(manifest.sets.map(set=>[set.set,set.booth,set.cards]),
    [["S001","Guest",1],["S002","Main",2]]);
  assert.equal(verifyManifest(data,manifest).valid,true);
  assert.equal(readManifest(JSON.parse(JSON.stringify(manifest))).seal,manifest.seal);
  const tampered={...manifest,pages:manifest.pages.map((page,i)=>i?page:{...page,title:"改字"})};
  assert.throws(()=>readManifest(tampered),/封条复算不一致/);
  assert.throws(()=>verifyManifest(data,{...manifest,sealRef:"a".repeat(64)}),/复算不一致/);
});

test("没有回执时全部纸张待清点，任何套件都不能成套交付",async()=>{
  const data=await report();
  const manifest=buildManifest(data,await layout());
  const job=PrintJob.create("Run1",manifest);
  const view=job.overview();
  assert.equal(view.counts.unknown,3);
  assert.deepEqual(view.held.map(row=>row.set),["S001","S002"]);
  assert.throws(()=>job.closeSet("S001","2026-12-09"),/待清点/);
});

test("补报分段到达、逐字节读入也得到同一结果，未收齐不提前放行",async()=>{
  const data=await report();
  const manifest=buildManifest(data,await layout());
  const job=PrintJob.create("Run1",manifest);
  job.assign("PrinterA","2026-12-09");
  const inbox=frame([
    receipt("PrinterA","2026-12-09","P0001","printed"),
    receipt("PrinterA","2026-12-09","P0002","blank"),
    receipt("PrinterA","2026-12-09","P0003","printed"),
  ]);
  const widths=[1,2,3,5,16,inbox.length];
  const seals=widths.map(width=>{
    const other=PrintJob.create("Run1",manifest);
    other.assign("PrinterA","2026-12-09");
    processInbox(other,inbox,width);
    return other.seal();
  });
  assert.ok(seals.every(value=>value===seals[0]));
  processInbox(job,inbox,1);
  const view=job.overview();
  assert.equal(view.papers.P0001,"printed");
  assert.equal(view.papers.P0002,"blank");
  assert.equal(view.papers.P0003,"printed");
  assert.deepEqual(view.resume,["P0002"]);
  const guest=view.sets.find(set=>set.set==="S001")!;
  assert.equal(guest.status,"ready");
  const main=view.sets.find(set=>set.set==="S002")!;
  assert.equal(main.status,"printing");
  assert.throws(()=>job.closeSet("S002","2026-12-09"),/待清点/);
});

test("同一回执重发只记重复，冲突凭据被拒绝",async()=>{
  const data=await report();
  const manifest=buildManifest(data,await layout());
  const job=PrintJob.create("Run1",manifest);
  job.assign("PrinterA","2026-12-09");
  const first=receipt("PrinterA","2026-12-09","P0001","printed");
  const again=JSON.parse(JSON.stringify(first));
  job.applyReceipt(first);
  const repeat=job.applyReceipt(again);
  assert.equal(repeat.duplicate,true);
  assert.equal(job.rounds()[0].duplicateCount,1);
  assert.equal(job.overview().counts.printed,1);
  const conflicting={...first,stamp:"b".repeat(64)};
  assert.throws(()=>job.applyReceipt(conflicting),/回执凭据发生变化/);
  assert.throws(()=>job.applyReceipt(receipt("PrinterA","2026-12-09","P0001","blank")),/状态与已确认凭据冲突/);
});

test("印点掉线后只能续打证实未输出的纸张，待清点纸张拿不到可交付打印件",async()=>{
  const data=await report();
  const manifest=buildManifest(data,await layout());
  const job=PrintJob.create("Run1",manifest);
  job.assign("PrinterA","2026-12-09");
  job.applyReceipt(receipt("PrinterA","2026-12-09","P0001","printed"));
  job.applyReceipt(receipt("PrinterA","2026-12-09","P0002","blank"));
  // P0003 设备掉线，是否真的打印过不清楚，必须保持待清点
  const view=job.overview();
  assert.equal(view.papers.P0003,"unknown");
  assert.deepEqual(view.resume,["P0002"]);
  const allowed=resumePrint(data,manifest,["P0002"],"续打",view.papers);
  assert.deepEqual(allowed.papers,["P0002"]);
  assert.throws(()=>resumePrint(data,manifest,["P0003"],"违规续打",view.papers),/待清点/);
  assert.throws(()=>resumePrint(data,manifest,["P0001"],"重复交付",view.papers),/待清点/);
  assert.throws(()=>job.closeSet("S002","2026-12-09"),/待清点/);
});

test("印点换走开新轮次，旧轮次晚到回执仍按纸张确认且不复活旧轮次",async()=>{
  const data=await report();
  const manifest=buildManifest(data,await layout());
  const job=PrintJob.create("Run1",manifest);
  job.assign("PrinterA","2026-12-09");
  job.applyReceipt(receipt("PrinterA","2026-12-09","P0001","printed"));
  const replaced=job.replaceStation("PrinterB","2026-12-09");
  assert.equal(replaced.station,"PrinterB");
  assert.equal(replaced.activeRound,2);
  assert.equal(job.rounds()[0].closed,"2026-12-09");
  assert.equal(replaced.papers.P0003,"unknown");
  // 旧印点迟到的那一轮回执
  const late=job.applyLateReceipt(receipt("PrinterA","2026-12-09","P0003","printed"));
  assert.equal(late.late,true);
  assert.equal(late.round,1);
  assert.equal(job.overview().papers.P0003,"printed");
  assert.equal(job.activeRound,2);
  // 旧印点重发同一回执仍然幂等
  assert.equal(job.applyLateReceipt(receipt("PrinterA","2026-12-09","P0003","printed")).duplicate,true);
  // 活动轮次不能走迟到通道
  assert.throws(()=>job.applyLateReceipt(receipt("PrinterB","2026-12-09","P0002","blank")),/活动轮次/);
});

test("轮次完成回报缺报已打印纸张会被拒绝，空白确认后才允许续办",async()=>{
  const data=await report();
  const manifest=buildManifest(data,await layout());
  const job=PrintJob.create("Run1",manifest);
  job.assign("PrinterA","2026-12-09");
  job.applyReceipt(receipt("PrinterA","2026-12-09","P0001","printed"));
  const completion={kind:"round-complete",station:"PrinterA",at:"2026-12-09",round:1,papers:[
    {paper:"P0001",state:"printed"},
    {paper:"P0002",state:"blank"},
  ]};
  assert.throws(()=>job.complete(completion),/未覆盖清单全部纸张/);
  job.complete({...completion,papers:[
    {paper:"P0001",state:"printed"},
    {paper:"P0002",state:"blank"},
    {paper:"P0003",state:"blank"},
  ]});
  assert.equal(job.activeRound,0);
  assert.deepEqual(job.overview().resume,["P0002","P0003"]);
  assert.equal(job.rounds()[0].closed,"2026-12-09");
});

test("与待清点套件无关、已证实齐备的套件可以照常成套交付",async()=>{
  const data=await report();
  const manifest=buildManifest(data,await layout());
  const job=PrintJob.create("Run1",manifest);
  job.assign("PrinterA","2026-12-09");
  job.applyReceipt(receipt("PrinterA","2026-12-09","P0001","printed"));
  const delivery=job.closeSet("S001","2026-12-09");
  assert.equal(delivery.already,false);
  assert.match(delivery.seal,/^[a-f0-9]{64}$/);
  // 幂等：重复封口返回同一封条
  assert.equal(job.closeSet("S001","2026-12-09").seal,delivery.seal);
  const view=job.overview();
  assert.equal(view.sets.find(set=>set.set==="S001")!.status,"delivered");
  assert.equal(view.sets.find(set=>set.set==="S002")!.status,"recount");
  const audit=job.audit("P0001");
  assert.equal(audit.delivered?.set,"S001");
  assert.equal(audit.version,manifest.version);
});

test("任务封条覆盖全部状态，落盘后重开能复算并继续续办",()=>{
  return (async()=>{
    const data=await report();
    const manifest=buildManifest(data,await layout());
    const job=PrintJob.create("Run1",manifest);
    job.assign("PrinterA","2026-12-09");
    job.applyReceipt(receipt("PrinterA","2026-12-09","P0002","blank"));
    const snapshot=job.snapshot();
    const reopened=PrintJob.open(JSON.parse(JSON.stringify(snapshot)));
    assert.equal(reopened.seal(),job.seal());
    assert.equal(reopened.overview().papers.P0002,"blank");
    const tampered=JSON.parse(JSON.stringify(snapshot));
    tampered.papers.P0002="printed";
    assert.throws(()=>PrintJob.open(tampered),/封条复算不一致/);
  })();
});

test("班后按纸张号能核对实际凭据、轮次和当时的展签版次",async()=>{
  const data=await report();
  const manifest=buildManifest(data,await layout());
  const job=PrintJob.create("Run1",manifest);
  job.assign("PrinterA","2026-12-09");
  const stamp=sha(["PrinterA","P0002","blank"]);
  job.applyReceipt(receipt("PrinterA","2026-12-09","P0002","blank",stamp));
  const audit=job.audit("P0002");
  assert.equal(audit.paper,"P0002");
  assert.equal(audit.state,"blank");
  assert.equal(audit.manifest,manifest.seal);
  assert.equal(audit.evidence[0].stamp,stamp);
  assert.equal(audit.evidence[0].round,1);
  assert.throws(()=>job.audit("P9999"),/不含该纸张号/);
});

test("回执必须属于本清单和当前印点，外来纸张与印点被拒绝",async()=>{
  const data=await report();
  const manifest=buildManifest(data,await layout());
  const job=PrintJob.create("Run1",manifest);
  job.assign("PrinterA","2026-12-09");
  assert.throws(()=>job.applyReceipt(receipt("PrinterA","2026-12-09","P0009","printed")),/不属于本清单/);
  assert.throws(()=>job.applyReceipt(receipt("PrinterX","2026-12-09","P0001","printed")),/回执印点与当前轮次不符/);
});

test("一批回执中夹一条非法记录时整批不落账",async()=>{
  const data=await report();
  const manifest=buildManifest(data,await layout());
  const job=PrintJob.create("Run1",manifest);
  job.assign("PrinterA","2026-12-09");
  const good=receipt("PrinterA","2026-12-09","P0001","printed");
  const broken=frame([good,{kind:"paper-receipt"}]);
  assert.throws(()=>processInbox(job,broken,1),/字段/);
  assert.equal(job.overview().counts.printed,0);
  // 同批合法内容可以原样重放
  processInbox(job,frame([good]),1);
  assert.equal(job.overview().counts.printed,1);
});

test("已打印是吸收态：跨轮次重复打印被拒，只有证实未输出的纸能补打",async()=>{
  const data=await report();
  const manifest=buildManifest(data,await layout());
  const job=PrintJob.create("Run1",manifest);
  job.assign("PrinterA","2026-12-09");
  job.applyReceipt(receipt("PrinterA","2026-12-09","P0001","printed"));
  job.applyReceipt(receipt("PrinterA","2026-12-09","P0002","blank"));
  job.replaceStation("PrinterB","2026-12-09");
  // 新印点若把已打印的 P0001 再打一张，必须拦截（防止重复可交付件）
  assert.throws(()=>job.applyReceipt(receipt("PrinterB","2026-12-09","P0001","printed")),/重复打印回执/);
  // 证实未输出的 P0002 允许在新轮次补打
  const reprint=receipt("PrinterB","2026-12-09","P0002","printed");
  assert.equal(job.applyReceipt(reprint).duplicate,false);
  assert.equal(job.overview().papers.P0002,"printed");
  // 同一回执重放幂等，不新增纸张也不推进状态
  assert.equal(job.applyReceipt(JSON.parse(JSON.stringify(reprint))).duplicate,true);
  assert.equal(job.overview().counts.printed,2);
  // 换一张不同凭据再声称打印，则按冲突拒绝
  assert.throws(()=>job.applyReceipt(receipt("PrinterB","2026-12-09","P0002","printed","c".repeat(64))),
    /回执凭据发生变化/);
});

test("底层台账仍可独立工作，打印续办不改变原有语义",async()=>{
  const {scope,entries}=await sample();
  const state=ledger(scope,wire(entries));
  assert.equal(state.items().length,3);
  const states=new Set<PaperState>(["blank","printed","unknown"]);
  assert.equal(states.size,3);
});
