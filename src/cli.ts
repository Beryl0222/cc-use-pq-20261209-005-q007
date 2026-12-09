import { request,review,issueSummary,sealCards,verifyCards } from "./cards.js";
import { count,day,id } from "./fields.js";
import { original,save,locate } from "./evidence.js";
import { audit,page,versionGaps,reportDigest } from "./history.js";
import { configuration,intake } from "./input.js";
import type { Receipt } from "./ledger.js";
import { reconcile,survey,surveyChecks } from "./reconcile.js";
import { Scope } from "./scope.js";
import { write } from "./writer.js";
import { need,IntakeError,Reader } from "./wire.js";

import { plan,tour,density } from "./planning.js";
import { printable,filterPrint,comparePrint,resumePrint } from "./labels.js";
import { comparison,difference,sessionCoverage } from "./decisions.js";
import { closeReceiving,expected,receiving,verifyReceiving } from "./receiving.js";
import { inspection,inspections } from "./inspection.js";
import { language } from "./fields.js";

import { compareSources,selectProofs } from "./crosscheck.js";

import { productGroups } from "./categories.js";
import { buildManifest,readManifest,verifyManifest } from "./printing.js";
import { PrintJob,processInbox } from "./job.js";
import { readFile } from "node:fs/promises";

const commands={
  products:["request","scope","file","chunk"],
  "compare-sources":["other","scope","file","chunk"],
  dossier:["selection","scope","file","chunk"],
  tour:["tour","scope","file","chunk"],
  density:["date","locale","hall","scope","file","chunk"],
  changes:["comparison","scope","file","chunk"],
  sessions:["sessions","scope","file","chunk"],
  print:["layout","output","scope","file","chunk"],
  "print-check":["layout","manifest","scope","file","chunk"],
  "print-selected":["layout","selection","output","scope","file","chunk"],
  "print-manifest":["layout","output","scope","file","chunk"],
  "manifest-verify":["manifest","scope","file","chunk"],
  "job-open":["manifest","job","at","output"],
  "job-status":["job"],
  "job-assign":["job","station","at","output"],
  "job-replace":["job","station","at","output"],
  "job-receipts":["job","inbox","output"],
  "job-late":["job","inbox","output"],
  "job-complete":["job","completion","output"],
  "job-resume":["job","papers","title","output","scope","file","chunk"],
  "job-deliver":["job","set","at","output"],
  "job-audit":["job","paper"],
  receiving:["expected","scope","file","chunk"],
  "close-receiving":["expected","output","scope","file","chunk"],
  "verify-receiving":["expected","proof","scope","file","chunk"],
  inspection:["appointments","scope","file","chunk"],
  inspect:["salvage","scope","file","chunk"],
  compare:["widths","scope","file","chunk"],
  encode:["entries","output","scope"],
  booth:["booth","date","scope"],
  review:["request","scope","file","chunk"],
  seal:["request","output","scope","file","chunk"],
  verify:["certificate","scope","file","chunk"],
  lot:["booth","source","lot","scope","file","chunk"],
  locate:["from","to","scope","file","chunk"],
  history:["booth","from","to","scope","file","chunk"],
  receipts:["source","status","after","limit","scope","file","chunk"],
  versions:["source","first","last","scope","file","chunk"],
  reconcile:["survey","scope","file","chunk"],
  shelves:["survey"],
} as const;

type Command=keyof typeof commands;
const streamCommands=new Set<Command>(["products","compare-sources","dossier","tour","density","changes",
  "sessions","print","print-check","print-selected","print-manifest","manifest-verify","job-resume",
  "receiving","close-receiving","verify-receiving","inspection","inspect","review","seal","verify",
  "lot","locate","history","receipts","versions","reconcile"]);

class Options {
  private readonly fields=new Map<string,string>();
  constructor(values:string[],allowed:readonly string[]){
    need(values.length%2===0,"option",0,"选项缺少参数");
    for(let at=0;at<values.length;at+=2){
      const flag=values[at];
      const parameter=values[at+1];
      const name=flag.slice(2);
      need(flag.startsWith("--")&&allowed.includes(name)&&parameter&&!parameter.startsWith("--")&&!this.fields.has(name),
        "option",0,"存在重复、未知或缺值选项");
      this.fields.set(name,parameter);
    }
  }

  optional(key:string){ return this.fields.get(key); }
  value(key:string,otherwise?:string){
    const result=this.fields.get(key)??otherwise;
    need(result!==undefined,"option",0,"缺少 --"+key);
    return result;
  }
  number(key:string,from:number,to:number,otherwise?:number){
    const value=this.value(key,otherwise?.toString());
    need(/^(?:0|[1-9][0-9]{0,15})$/.test(value),key,0,"选项需要有效整数");
    return count(Number(value),key,from,to);
  }
  boolean(key:string){
    const value=this.value(key,"no");
    need(value==="yes"||value==="no",key,0,"选项需要 yes 或 no");
    return value==="yes";
  }
  id(key:string){ return id(this.value(key),key); }
}

const pretty=(result:unknown)=>JSON.stringify(result,null,2)+"\n";

async function loadJob(path:string){
  return PrintJob.open(await configuration(path,8*1024*1024));
}

async function persist(job:PrintJob,path:string|undefined){
  const snapshot=job.snapshot();
  if(path) await save(path,pretty(snapshot));
  return snapshot;
}

function paperList(value:string){
  const papers=value.split(",").map(item=>item.trim()).filter(Boolean);
  need(papers.length,"paper",0,"至少指定一张纸");
  return papers;
}

async function inboxBytes(path:string){
  const data=await readFile(path);
  need(data.length<=8*1024*1024,"inbox",0,"回执文件超过容量");
  return data;
}

function receiptStatus(value:string|undefined){
  if(value===undefined) return undefined;
  need(value==="accepted"||value==="abandoned"||value==="duplicate","status",0,"回执状态不合法");
  return value as Receipt["status"];
}

async function jobCommands(command:Command,opts:Options){
  switch(command){
    case "job-open":{
      const manifest=readManifest(await configuration(opts.value("manifest"),8*1024*1024));
      const job=PrintJob.create(opts.id("job"),manifest);
      await persist(job,opts.value("output"));
      return job.overview();
    }
    case "job-status": return (await loadJob(opts.value("job"))).overview();
    case "job-assign":{
      const job=await loadJob(opts.value("job"));
      const overview=job.assign(opts.id("station"),day(opts.value("at")));
      await persist(job,opts.value("output"));
      return overview;
    }
    case "job-replace":{
      const job=await loadJob(opts.value("job"));
      const overview=job.replaceStation(opts.id("station"),day(opts.value("at")));
      await persist(job,opts.value("output"));
      return overview;
    }
    case "job-receipts":{
      const job=await loadJob(opts.value("job"));
      const result=processInbox(job,await inboxBytes(opts.value("inbox")));
      await persist(job,opts.value("output"));
      return {processed:result.accepted.length,overview:result.overview};
    }
    case "job-late":{
      const job=await loadJob(opts.value("job"));
      const reader=new Reader();
      const rows:unknown[]=[];
      const bytes=await inboxBytes(opts.value("inbox"));
      reader.push(bytes,record=>rows.push(job.applyLateReceipt(record.value,record.body.from)));
      reader.finish();
      await persist(job,opts.value("output"));
      return {processed:rows.length,accepted:rows,overview:job.overview()};
    }
    case "job-complete":{
      const job=await loadJob(opts.value("job"));
      const overview=job.complete(await configuration(opts.value("completion"),8*1024*1024));
      await persist(job,opts.value("output"));
      return overview;
    }
    case "job-resume":{
      const job=await loadJob(opts.value("job"));
      const papers=paperList(opts.value("papers"));
      const view=job.overview();
      const allowed=new Set(view.resume);
      need(papers.every(paper=>allowed.has(paper)),"paper",0,"只有已证实未输出的纸张才能续打，待清点纸张须人工清点");
      const scope=new Scope(await configuration(opts.value("scope")));
      const report=await intake(opts.value("file"),scope,opts.number("chunk",1,1024*1024,8192),false);
      const result=resumePrint(report,job.manifest,papers,opts.value("title"),view.papers);
      if(opts.optional("output")) await save(opts.value("output"),result.html);
      const {html,...receipt}=result;
      return receipt;
    }
    case "job-deliver":{
      const job=await loadJob(opts.value("job"));
      const delivery=job.closeSet(opts.id("set"),day(opts.value("at")));
      await persist(job,opts.value("output"));
      return delivery;
    }
    case "job-audit":{
      const job=await loadJob(opts.value("job"));
      return job.audit(opts.value("paper"));
    }
  }
  throw new IntakeError("command",0,"未知操作");
}

async function execute(command:Command,opts:Options){
  if(command==="shelves") return surveyChecks(survey(await configuration(opts.value("survey"),5*1024*1024)));
  const makeScope=async()=>new Scope(await configuration(opts.value("scope")));
  if(command==="booth") return (await makeScope()).report(opts.id("booth"),day(opts.value("date")));
  if(command==="encode"){
    const output=write(await configuration(opts.value("entries"),12*1024*1024),await makeScope());
    await save(opts.value("output"),output.bytes);
    return {bytes:output.bytes.length,receipts:output.receipts};
  }
  if(command==="compare"){
    const scope=await makeScope();
    const file=opts.value("file");
    const widths=opts.value("widths","1,83,4096").split(",").map(value=>{
      need(/^[1-9][0-9]{0,6}$/.test(value),"width",0,"读取宽度无效");
      return count(Number(value),"width",1,1024*1024);
    });
    need(widths.length>=2&&widths.length<=6&&new Set(widths).size===widths.length,"widths",0,"指定两至六个不同读取宽度");
    const results:{width:number;fingerprint:string;failure:Awaited<ReturnType<typeof intake>>["failure"]}[]=[];
    for(const width of widths){
      const result=await intake(file,scope,width,true);
      results.push({width,fingerprint:reportDigest(result),failure:result.failure});
    }
    return {same:results.every(row=>row.fingerprint===results[0].fingerprint),results};
  }
  if(!streamCommands.has(command)||command==="job-resume"){
    return jobCommands(command,opts);
  }
  const scope=await makeScope();
  const report=await intake(opts.value("file"),scope,opts.number("chunk",1,1024*1024,8192),
    command==="inspect"&&opts.boolean("salvage"));
  const ledger=report.ledger;
  switch(command){
    case "tour": return plan(ledger,tour(await configuration(opts.value("tour"))));
    case "density": return density(ledger,{date:day(opts.value("date")),locale:language(opts.value("locale")),hall:opts.optional("hall")});
    case "changes":{
      const {before,after}=comparison(await configuration(opts.value("comparison")));
      return difference(ledger,before,after);
    }
    case "sessions": return sessionCoverage(ledger,await configuration(opts.value("sessions")));
    case "inspection": return inspection(ledger,inspections(await configuration(opts.value("appointments"))));
    case "print":
    case "print-selected":{
      const input=await configuration(opts.value("layout"));
      const output=command==="print"?printable(report,input):filterPrint(report,input,await configuration(opts.value("selection")));
      if(opts.optional("output")) await save(opts.value("output"),output.html);
      const {html,...receipt}=output;
      return receipt;
    }
    case "print-check": return comparePrint(report,await configuration(opts.value("layout")),await configuration(opts.value("manifest")));
    case "print-manifest":{
      const manifest=buildManifest(report,await configuration(opts.value("layout")));
      if(opts.optional("output")) await save(opts.value("output"),pretty(manifest));
      return {seal:manifest.seal,version:manifest.version,pages:manifest.pages.length,sets:manifest.sets.length};
    }
    case "manifest-verify": return verifyManifest(report,await configuration(opts.value("manifest"),8*1024*1024));
    case "receiving":
    case "close-receiving":
    case "verify-receiving":{
      const registry=expected(await configuration(opts.value("expected")));
      if(command==="receiving") return receiving(ledger,registry);
      if(command==="verify-receiving") return verifyReceiving(report,registry,await configuration(opts.value("proof"),8*1024*1024));
      const proof=closeReceiving(report,registry);
      if(opts.optional("output")) await save(opts.value("output"),pretty(proof));
      return proof;
    }
    case "compare-sources": return compareSources(report,await intake(opts.value("other"),scope,
      opts.number("chunk",1,1024*1024,8192),false));
    case "dossier":{
      const query=selectProofs(report,await configuration(opts.value("selection")));
      const {proofs,...summary}=query;
      const documents=await original(opts.value("file"),report,proofs);
      return {...summary,documents};
    }
    case "products": return productGroups(ledger,request(await configuration(opts.value("request"))));
    case "inspect": return issueSummary(report);
    case "review": return review(ledger,request(await configuration(opts.value("request"))));
    case "seal":{
      const cards=sealCards(report,request(await configuration(opts.value("request"))));
      if(opts.optional("output")) await save(opts.value("output"),pretty(cards));
      return cards;
    }
    case "verify": return verifyCards(report,await configuration(opts.value("certificate"),8*1024*1024));
    case "locate": return locate(report,{from:opts.number("from",0,report.length),to:opts.number("to",0,report.length)});
    case "lot":{
      const item=ledger.get(opts.id("source"),opts.id("booth"),opts.id("lot"));
      need(item,"lot",0,"未查到该机构的样品");
      const evidence=item.withdrawal?[item.proof,item.withdrawal.proof]:[item.proof];
      return {item,documents:await original(opts.value("file"),report,evidence)};
    }
    case "history": return audit(ledger,opts.id("booth"),day(opts.value("from")),day(opts.value("to")));
    case "receipts": return page(ledger,opts.number("after",0,4000,0),opts.number("limit",1,200,20),
      {source:opts.optional("source"),status:receiptStatus(opts.optional("status"))});
    case "versions": return versionGaps(ledger.records(),opts.id("source"),
      opts.number("first",1,1_000_000),opts.number("last",1,1_000_000));
    case "reconcile": return reconcile(ledger,survey(await configuration(opts.value("survey"),5*1024*1024)));
  }
  throw new IntakeError("command",0,"未知操作");
}

try {
  const [command,...args]=process.argv.slice(2);
  if(command===undefined||command==="--help"&&!args.length){
    process.stdout.write(pretty({usage:"npm start -- COMMAND --scope FILE --file SOURCE",commands:Object.keys(commands)}));
  }else{
    need(Object.hasOwn(commands,command),"command",0,"未知操作");
    const action=command as Command;
    process.stdout.write(pretty(await execute(action,new Options(args,commands[action]))));
  }
}catch(error){
  const result=error instanceof IntakeError?{code:error.code,at:error.at,message:error.message}:
    {code:"operation",message:error instanceof Error?error.message:String(error)};
  process.stderr.write(pretty(result));
  process.exitCode=2;
}
