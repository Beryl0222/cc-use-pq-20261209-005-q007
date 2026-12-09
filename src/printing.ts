import { createHash } from "node:crypto";
import { checksum,count,id,list,note,object,order } from "./fields.js";
import type { Intake } from "./input.js";
import { request,sealCards } from "./cards.js";
import { need } from "./wire.js";

export interface ManifestPage {
  paper:string;
  booth:string;
  source:string;
  lot:string;
  title:string;
  origin:string;
  grams:number;
  proof:string;
}

export interface ManifestSet {
  set:string;
  booth:string;
  papers:string[];
  cards:number;
}

export interface PrintManifest {
  schema:1;
  name:string;
  request:ReturnType<typeof request>;
  scope:string;
  input:{digest:string;len:number};
  sealRef:string;
  version:string;
  pages:ManifestPage[];
  sets:ManifestSet[];
  held:number;
  seal:string;
}

export function manifestVersion(sealRef:string){
  return sealRef.slice(0,12);
}

function paperNumber(raw:unknown,at=0){
  need(typeof raw==="string"&&/^P[0-9]{4}$/.test(raw),"paper",at,"纸张号须为 P 加四位顺序数字");
  return raw;
}

function groupKey(card:ManifestPage){
  return card.booth;
}

export function buildManifest(report:Intake,data:unknown):PrintManifest{
  need(!report.failure,"manifest",0,"只有完整声明才能生成打印清单");
  const row=object(data,["title","request"]);
  const name=note(row.title,"title",100);
  const find=request(row.request);
  const sealed=sealCards(report,find);
  const pages:ManifestPage[]=sealed.cards.map((card,index)=>{
    need(card.title,"manifest",0,"准印展签缺少对应语种称谓");
    return {paper:"P"+String(index+1).padStart(4,"0"),
      booth:card.booth,source:card.source,lot:card.lot,title:card.title,
      origin:card.origin,grams:card.grams,proof:card.proof.hash};
  });
  need(pages.length,"manifest",0,"准印范围没有可打印的展签");
  const groups=new Map<string,ManifestPage[]>();
  for(const page of pages){
    const values=groups.get(groupKey(page))??[];
    values.push(page);
    groups.set(groupKey(page),values);
  }
  const sets:ManifestSet[]=[...groups.keys()].sort(order).map((booth,index)=>({
    set:"S"+String(index+1).padStart(3,"0"),
    booth,
    papers:groups.get(booth)!.map(page=>page.paper),
    cards:groups.get(booth)!.length,
  }));
  const proof={schema:1 as const,name,request:find,scope:report.ledger.scope.digest,
    input:{digest:report.digest,len:report.length},sealRef:sealed.seal,
    version:manifestVersion(sealed.seal),pages,sets,held:sealed.held};
  const seal=createHash("sha256").update(JSON.stringify(proof)).digest("hex");
  return {...proof,seal};
}

export function readManifest(raw:unknown):PrintManifest{
  const row=object(raw,["schema","name","request","scope","input","sealRef","version","pages","sets","held","seal"]);
  need(row.schema===1,"manifest",0,"打印清单格式不符");
  checksum(row.seal);
  const scope=checksum(row.scope);
  const input=object(row.input,["digest","len"]);
  const inputDigest=checksum(input.digest);
  const inputLen=count(input.len,"len",0,48*1024*1024);
  const sealRef=checksum(row.sealRef);
  const name=note(row.name,"name",100);
  const find=request(row.request);
  const pages=list(row.pages,32000,"pages").map((item,index)=>{
    const page=object(item,["paper","booth","source","lot","title","origin","grams","proof"],index);
    return {paper:paperNumber(page.paper,index),booth:id(page.booth,"booth"),source:id(page.source,"source"),
      lot:id(page.lot,"lot"),title:note(page.title,"title",120,index),origin:id(page.origin,"origin"),
      grams:count(page.grams,"grams",1,1_000_000,index),proof:checksum(page.proof,index)};
  });
  const papers=new Set<string>();
  for(const page of pages) need(!papers.has(page.paper)&&papers.add(page.paper),"paper",0,"清单内纸张号重复");
  const pageIndex=new Map(pages.map(page=>[page.paper,page]));
  const sets=list(row.sets,150,"sets").map((item,index)=>{
    const set=object(item,["set","booth","papers","cards"],index);
    const setId=id(set.set,"set");
    need(/^S[0-9]{3}$/.test(setId),"set",index,"套件号须为 S 加三位顺序数字");
    const booth=id(set.booth,"booth");
    const setPapers=list(set.papers,32000,"papers",index).map((paper,at)=>paperNumber(paper,at));
    need(new Set(setPapers).size===setPapers.length,"papers",index,"套件内纸张重复");
    for(const paper of setPapers){
      const page=pageIndex.get(paper);
      need(page&&page.booth===booth,"papers",index,"套件纸张与展位不一致");
    }
    const cards=count(set.cards,"cards",1,32000,index);
    need(cards===setPapers.length,"cards",index,"套件计数与纸张不符");
    return {set:setId,booth,papers:setPapers,cards};
  });
  need(new Set(sets.map(set=>set.set)).size===sets.length,"sets",0,"套件号重复");
  const covered=new Set(sets.flatMap(set=>set.papers));
  need(covered.size===pages.length&&pages.every(page=>covered.has(page.paper)),"sets",0,"套件未覆盖清单全部纸张");
  const held=count(row.held,"held",0,32000);
  const proof={schema:1 as const,name,request:find,scope,input:{digest:inputDigest,len:inputLen},sealRef,
    version:manifestVersion(sealRef),pages,sets,held};
  need(createHash("sha256").update(JSON.stringify(proof)).digest("hex")===checksum(row.seal),"manifest",0,"打印清单封条复算不一致");
  need(proof.version===row.version,"manifest",0,"清单版次与展签封条不符");
  return {...proof,seal:row.seal as string};
}

export function verifyManifest(report:Intake,raw:unknown){
  const manifest=readManifest(raw);
  need(!report.failure,"manifest",0,"残缺原件不能核对打印清单");
  need(manifest.scope===report.ledger.scope.digest,"manifest_scope",0,"许可登记已变化");
  need(manifest.input.digest===report.digest&&manifest.input.len===report.length,"manifest_input",0,"清单来自另一份原件");
  const rebuilt=buildManifest(report,{title:manifest.name,request:manifest.request});
  need(JSON.stringify(rebuilt)===JSON.stringify(manifest),"manifest_proof",0,"打印清单与核准展签复算不一致");
  return {valid:true,seal:manifest.seal,version:manifest.version,
    pages:manifest.pages.length,sets:manifest.sets.length};
}
