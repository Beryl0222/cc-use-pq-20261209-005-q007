import { createHash } from "node:crypto";
import { checksum,count,day,id,list,object } from "./fields.js";
import { Reader,type Record } from "./wire.js";
import { readManifest,type PrintManifest } from "./printing.js";
import { need } from "./wire.js";

export type PaperState="blank"|"printed"|"unknown";
export type SetStatus="delivered"|"recount"|"printing"|"ready";

export interface RoundReport {
  round:number;
  station:string;
  opened:string;
  closed:string|null;
  receiptCount:number;
  duplicateCount:number;
  late:boolean;
  papers:{paper:string;state:Exclude<PaperState,"unknown">}[];
}

export interface SetProgress {
  set:string;
  booth:string;
  papers:{paper:string;state:PaperState}[];
  printed:number;
  blank:number;
  unknown:number;
  status:SetStatus;
  sealed:string|null;
}

export interface DeliveryRecord {
  set:string;
  at:string;
  seal:string;
  papers:string[];
}

export interface JobSnapshot {
  schema:1;
  job:string;
  manifest:PrintManifest;
  station:string|null;
  activeRound:number;
  nextRound:number;
  papers:{[paper:string]:PaperState};
  rounds:RoundStateData[];
  deliveries:DeliveryRecord[];
  seal:string;
}

interface Stamped {
  paper:string;
  state:Exclude<PaperState,"unknown">;
  stamp:string;
}

interface RoundStateData {
  round:number;
  station:string;
  opened:string;
  closed:string|null;
  reports:Stamped[];
  seen:{[paper:string]:string};
  duplicates:number;
  late:boolean;
}

class RoundState {
  reports:Stamped[]=[];
  seen:{[paper:string]:string}={};
  duplicates=0;
  late=false;
  constructor(readonly round:number,readonly station:string,readonly opened:string,public closed:string|null) {}
}

function stamp(raw:unknown,at=0){
  need(typeof raw==="string"&&/^[a-f0-9]{64}$/.test(raw),"stamp",at,"回执需要 64 字符的纸张凭据");
  return raw;
}

function paperValue(raw:unknown,at=0){
  need(typeof raw==="string"&&/^P[0-9]{4}$/.test(raw),"paper",at,"纸张号须为 P 加四位顺序数字");
  return raw;
}

function receiptMessage(raw:unknown,at:number){
  const row=object(raw,["kind","station","at","paper","state","stamp"]);
  need(row.kind==="paper-receipt","message",at,"不是纸张回执");
  const state=row.state;
  need(state==="blank"||state==="printed","state",at,"回执只能确认未输出或已打印");
  return {kind:"paper-receipt" as const,station:id(row.station,"station",at),at:day(row.at,at),
    paper:paperValue(row.paper,at),state:state as "blank"|"printed",stamp:stamp(row.stamp,at)};
}

function completionMessage(raw:unknown,at:number){
  const row=object(raw,["kind","station","at","round","papers"]);
  need(row.kind==="round-complete","message",at,"不是轮次完成回报");
  const papers=list(row.papers,32000,"papers",at).map(item=>{
    const paper=object(item,["paper","state"],at);
    const state=paper.state;
    need(state==="blank"||state==="printed","state",at,"完成回报只能声明未输出或已打印");
    return {paper:paperValue(paper.paper,at),state:state as "blank"|"printed"};
  });
  return {kind:"round-complete" as const,station:id(row.station,"station",at),at:day(row.at,at),
    round:count(row.round,"round",1,1_000_000,at),papers};
}

export class PrintJob {
  private readonly paperState=new Map<string,PaperState>();
  private readonly roundState=new Map<number,RoundState>();
  readonly deliveries:DeliveryRecord[]=[];
  station:string|null=null;
  activeRound=0;
  private nextRound=1;
  private roundOrder:number[]=[];

  private constructor(readonly job:string,readonly manifest:PrintManifest){
    for(const page of manifest.pages) this.paperState.set(page.paper,"unknown");
  }

  static create(job:string,manifest:PrintManifest){
    id(job,"job");
    need(manifest.pages.length,"job",0,"空清单不能开印");
    return new PrintJob(job,manifest);
  }

  static open(raw:unknown):PrintJob{
    const snapshot=object(raw,["schema","job","manifest","station","activeRound","nextRound",
      "papers","rounds","deliveries","seal"]);
    need(snapshot.schema===1,"job",0,"打印任务格式不符");
    const manifest=readManifest(snapshot.manifest);
    const instance=new PrintJob(id(snapshot.job,"job"),manifest);
    need(snapshot.papers!==null&&typeof snapshot.papers==="object"&&!Array.isArray(snapshot.papers),
      "papers",0,"纸张状态登记格式不符");
    const states=snapshot.papers as {[name:string]:unknown};
    for(const page of manifest.pages){
      const state=states[page.paper];
      need(state==="blank"||state==="printed"||state==="unknown","state",0,"纸张状态不合法");
      instance.paperState.set(page.paper,state);
    }
    instance.station=snapshot.station===null?null:id(snapshot.station,"station");
    instance.activeRound=count(snapshot.activeRound,"activeRound",0,1_000_000);
    instance.nextRound=count(snapshot.nextRound,"nextRound",1,1_000_001);
    const rounds=list(snapshot.rounds,8000,"rounds");
    for(const row of rounds){
      const item=object(row,["round","station","opened","closed","reports","seen","duplicates","late"]);
      const round=new RoundState(count(item.round,"round",1,1_000_000),id(item.station,"station"),
        day(item.opened),item.closed===null?null:day(item.closed));
      round.duplicates=count(item.duplicates,"duplicates",0,1_000_000);
      round.late=item.late===true;
      need(item.seen!==null&&typeof item.seen==="object"&&!Array.isArray(item.seen),"seen",0,"回执索引格式不符");
      for(const [paper,value] of Object.entries(item.seen as object)) round.seen[paperValue(paper)]=stamp(value);
      round.reports=list(item.reports,32000,"reports").map(paper=>{
        const entry=object(paper,["paper","state","stamp"]);
        const state=entry.state;
        need(state==="blank"||state==="printed","state",0,"历史回报状态不合法");
        return {paper:paperValue(entry.paper),state:state as "blank"|"printed",stamp:stamp(entry.stamp)};
      });
      instance.roundState.set(round.round,round);
      instance.roundOrder.push(round.round);
    }
    const deliveries=list(snapshot.deliveries,150,"deliveries");
    for(const row of deliveries){
      const item=object(row,["set","at","seal","papers"]);
      instance.deliveries.push({set:id(item.set,"set"),at:day(item.at),seal:checksum(item.seal),
        papers:list(item.papers,32000,"papers").map(paper=>paperValue(paper))});
    }
    need(instance.seal()===snapshot.seal,"job",0,"打印任务封条复算不一致");
    return instance;
  }

  private knownPaper(paper:string){
    need(this.paperState.has(paper),"paper",0,"回执纸张不属于本清单");
    return paper;
  }

  private ensureRound(station:string,at:string){
    let round=this.roundState.get(this.activeRound);
    if(round) return round;
    round=new RoundState(this.nextRound,station,at,null);
    this.roundState.set(round.round,round);
    this.roundOrder.push(round.round);
    this.activeRound=round.round;
    this.nextRound=round.round+1;
    if(this.station===null) this.station=station;
    return round;
  }

  assign(station:string,at:string){
    station=id(station,"station");
    at=day(at);
    const round=this.ensureRound(station,at);
    need(round.station===station,"station",0,"该轮次已指派给另一台印点");
    this.station=station;
    return this.overview();
  }

  /** 印点换走：未决纸张全部保持待清点，后续在新轮次续办。 */
  replaceStation(station:string,at:string){
    station=id(station,"station");
    at=day(at);
    const previous=this.roundState.get(this.activeRound);
    if(previous){
      need(previous.station!==station,"station",0,"新印点不能与被换走的印点同名");
      previous.closed=at;
    }
    this.activeRound=0;
    this.station=null;
    return this.assign(station,at);
  }

  private register(round:RoundState,message:ReturnType<typeof receiptMessage>){
    const paper=this.knownPaper(message.paper);
    const current=this.paperState.get(paper)!;
    const earlier=round.seen[paper];
    // 已打印是吸收态：无论是否重放，再来一张 printed 回执都意味着可能产生重复可交付件，必须拒绝。
    if(earlier!==undefined&&current==="printed"&&message.state==="printed"){
      need(earlier===message.stamp,"receipt_conflict",0,"同一纸张的回执凭据发生变化");
      round.duplicates++;
      return {duplicate:true,paper,round:round.round,station:round.station};
    }
    if(earlier!==undefined){
      need(current===message.state,"receipt_conflict",0,"纸张实际状态与已确认凭据冲突");
      need(earlier===message.stamp,"receipt_conflict",0,"同一纸张的回执凭据发生变化");
      round.duplicates++;
      return {duplicate:true,paper,round:round.round,station:round.station};
    }
    round.seen[paper]=message.stamp;
    round.reports.push({paper,state:message.state,stamp:message.stamp});
    // 同轮次内只能确认一次；跨轮次时，证实未输出的纸张允许补打（blank→printed）。
    if(current==="unknown") this.paperState.set(paper,message.state);
    else if(current==="blank"&&message.state==="printed") this.paperState.set(paper,"printed");
    else need(current===message.state&&message.state==="blank","receipt_conflict",0,
      "纸张已经证实打印，不能再接受重复打印回执");
    return {duplicate:false,paper,round:round.round,station:round.station,state:message.state};
  }

  applyReceipt(raw:unknown,at=0){
    const message=receiptMessage(raw,at);
    const round=this.ensureRound(message.station,message.at);
    need(round.station===message.station,"station",at,"回执印点与当前轮次不符");
    return this.register(round,message);
  }

  /** 晚到的旧轮次回执：只允许确认仍未决的纸张，不能复活已结束的轮次。 */
  applyLateReceipt(raw:unknown,at=0){
    const message=receiptMessage(raw,at);
    const known=[...this.roundState.values()].filter(row=>row.station===message.station)
      .sort((a,b)=>b.round-a.round)[0];
    need(known,"station",at,"找不到该印点的历史轮次");
    need(known.closed!==null,"round",at,"活动轮次请走普通回执");
    known.late=true;
    return {...this.register(known,message),late:true};
  }

  complete(raw:unknown,at=0){
    const message=completionMessage(raw,at);
    const round=this.ensureRound(message.station,message.at);
    need(round.station===message.station,"station",at,"完成回报印点与当前轮次不符");
    need(round.round===message.round,"round",at,"完成回报轮次与当前轮次不符");
    need(round.closed===null,"round",at,"该轮次已经结束");
    const claimed=new Map(message.papers.map(row=>[this.knownPaper(row.paper),row.state]));
    for(const page of this.manifest.pages){
      const paper=page.paper;
      const state=claimed.get(paper);
      need(state!==undefined,"round",at,"完成回报未覆盖清单全部纸张");
      const current=this.paperState.get(paper)!;
      if(current==="unknown") this.paperState.set(paper,state);
      else if(current==="blank"&&state==="printed") this.paperState.set(paper,"printed");
      else need(current===state,"receipt_conflict",at,"完成回报与已确认纸张状态冲突");
    }
    need(claimed.size===this.manifest.pages.length,"round",at,"完成回报含有清单之外的纸张");
    round.closed=message.at;
    this.activeRound=0;
    return this.overview();
  }

  setProgress():SetProgress[]{
    return this.manifest.sets.map(set=>{
      const papers=set.papers.map(paper=>({paper,state:this.paperState.get(paper)!}));
      const printed=papers.filter(row=>row.state==="printed").length;
      const blank=papers.filter(row=>row.state==="blank").length;
      const unknown=papers.filter(row=>row.state==="unknown").length;
      const delivery=this.deliveries.find(row=>row.set===set.set);
      let status:SetStatus;
      if(delivery) status="delivered";
      else if(unknown) status="recount";
      else if(blank) status="printing";
      else status="ready";
      return {set:set.set,booth:set.booth,papers,printed,blank,unknown,
        status,sealed:delivery?.seal??null};
    });
  }

  rounds():RoundReport[]{
    return this.roundOrder.map(id=>{
      const round=this.roundState.get(id)!;
      return {round:round.round,station:round.station,opened:round.opened,closed:round.closed,
        receiptCount:round.reports.length,duplicateCount:round.duplicates,late:round.late,
        papers:round.reports.map(({paper,state})=>({paper,state}))};
    });
  }

  private resumable(){
    return this.manifest.pages.filter(page=>this.paperState.get(page.paper)==="blank");
  }

  overview(){
    const sets=this.setProgress();
    return {
      job:this.job,version:this.manifest.version,manifest:this.manifest.seal,
      station:this.station,activeRound:this.activeRound,
      papers:Object.fromEntries(this.manifest.pages.map(page=>[page.paper,this.paperState.get(page.paper)!])),
      counts:{printed:[...this.paperState.values()].filter(state=>state==="printed").length,
        blank:[...this.paperState.values()].filter(state=>state==="blank").length,
        unknown:[...this.paperState.values()].filter(state=>state==="unknown").length},
      resume:this.resumable().map(page=>page.paper),
      sets,
      held:sets.filter(set=>set.status==="recount").map(set=>({set:set.set,
        papers:set.papers.filter(row=>row.state==="unknown").map(row=>row.paper)})),
      rounds:this.rounds(),
    };
  }

  closeSet(setId:string,at:string){
    at=day(at);
    const set=this.manifest.sets.find(row=>row.set===setId);
    need(set,"set",0,"清单不含该套件");
    const prior=this.deliveries.find(row=>row.set===setId);
    if(prior) return {set:setId,already:true,seal:prior.seal,papers:prior.papers};
    const states=set.papers.map(paper=>this.paperState.get(paper)!);
    need(states.every(state=>state==="printed"),"recount",0,
      "套件仍有未证实或待清点纸张，不能成套交付");
    const document={schema:1,job:this.job,set:set.set,booth:set.booth,at,
      manifest:this.manifest.seal,version:this.manifest.version,papers:set.papers};
    const seal=createHash("sha256").update(JSON.stringify(document)).digest("hex");
    this.deliveries.push({set:set.set,at,seal,papers:[...set.papers]});
    return {set:setId,already:false,seal,papers:set.papers};
  }

  audit(paper:string){
    const page=this.manifest.pages.find(row=>row.paper===paper);
    need(page,"paper",0,"清单不含该纸张号");
    const evidence=this.roundOrder.flatMap(id=>{
      const round=this.roundState.get(id)!;
      return round.reports.filter(row=>row.paper===paper)
        .map(row=>({round:round.round,station:round.station,state:row.state,stamp:row.stamp,
          late:round.late}));
    });
    const delivery=this.deliveries.find(row=>row.papers.includes(paper))??null;
    return {paper,booth:page.booth,source:page.source,lot:page.lot,version:this.manifest.version,
      manifest:this.manifest.seal,state:this.paperState.get(paper)!,evidence,
      delivered:delivery?{set:delivery.set,at:delivery.at,seal:delivery.seal}:null};
  }

  seal(){
    const snapshot=this.snapshot();
    const {seal:_,...proof}=snapshot;
    return createHash("sha256").update(JSON.stringify(proof)).digest("hex");
  }

  snapshot():JobSnapshot{
    const papers=Object.fromEntries(this.manifest.pages.map(page=>[page.paper,this.paperState.get(page.paper)!]));
    const rounds:RoundStateData[]=this.roundOrder.map(id=>{
      const round=this.roundState.get(id)!;
      return {round:round.round,station:round.station,opened:round.opened,closed:round.closed,
        reports:round.reports.map(row=>({...row})),seen:{...round.seen},
        duplicates:round.duplicates,late:round.late};
    });
    const proof={schema:1 as const,job:this.job,manifest:this.manifest,station:this.station,
      activeRound:this.activeRound,nextRound:this.nextRound,papers,rounds,
      deliveries:this.deliveries.map(row=>({...row}))};
    return {...proof,seal:createHash("sha256").update(JSON.stringify(proof)).digest("hex")};
  }

  /** 以当前状态为蓝本复制一份，用于先试算后提交的整批处理。 */
  clone():PrintJob{
    return PrintJob.open(JSON.parse(JSON.stringify(this.snapshot())) as unknown);
  }

  /** 试算成功后，把另一份同任务的结果整体搬回本任务。 */
  adopt(other:PrintJob){
    need(other.job===this.job&&other.manifest.seal===this.manifest.seal,"job",0,"只能并入同清单的同名任务");
    const snapshot=other.snapshot();
    this.paperState.clear();
    for(const [paper,state] of Object.entries(snapshot.papers)) this.paperState.set(paper,state);
    this.roundState.clear();
    this.roundOrder=[];
    for(const data of snapshot.rounds){
      const round=new RoundState(data.round,data.station,data.opened,data.closed);
      round.duplicates=data.duplicates;
      round.late=data.late;
      round.seen={...data.seen};
      round.reports=data.reports.map(row=>({...row}));
      this.roundState.set(round.round,round);
      this.roundOrder.push(round.round);
    }
    this.deliveries.length=0;
    this.deliveries.push(...snapshot.deliveries.map(row=>({...row})));
    this.station=snapshot.station;
    this.activeRound=snapshot.activeRound;
    this.nextRound=snapshot.nextRound;
  }
}

/** 分段、逐字节读取同一批回执：全部记录先通过校验，再统一落账，任一非法则整批不生效。 */
export function processInbox(job:PrintJob,bytes:Uint8Array,width=8192){
  const reader=new Reader();
  const records:Record[]=[];
  for(let position=0;position<bytes.length;position+=width){
    reader.push(bytes.subarray(position,position+width),record=>records.push(record));
  }
  reader.finish();
  const trial=job.clone();
  const accepted=records.map(record=>{
    const raw=record.value as {kind?:unknown}|null;
    if(raw?.kind==="round-complete") return trial.complete(record.value,record.body.from);
    return trial.applyReceipt(record.value,record.body.from);
  });
  job.adopt(trial);
  return {accepted,overview:job.overview()};
}
