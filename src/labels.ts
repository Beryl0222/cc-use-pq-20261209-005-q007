import { createHash } from "node:crypto";
import { checksum,id,list,note,object,order } from "./fields.js";
import type { Intake } from "./input.js";
import { request,sealCards } from "./cards.js";
import { need } from "./wire.js";
import type { PrintManifest } from "./printing.js";

function escape(text:string){
  return text.replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;")
    .replaceAll('"',"&quot;").replaceAll("'","&#x27;");
}

function cardHeading(label:string,locale:string){
  return '<!DOCTYPE html>\n<html lang="'+escape(locale)+'"><head><meta charset="utf-8">'+
    "<title>"+escape(label)+"</title></head><body><h1>"+escape(label)+"</h1>";
}

type Card=ReturnType<typeof sealCards>["cards"][number];

function cardLine(card:Card){
  return '<article id="'+escape([card.booth,card.source,card.lot].join("-"))+'">'+
    '<h2>'+escape(card.title??"")+'</h2><p>'+escape(card.origin)+'</p><p>'+
    escape(card.booth)+' · '+String(card.grams)+' g</p></article>';
}

function boothSections(cards:Card[]){
  const grouped=new Map<string,Card[]>();
  for(const row of cards){
    const values=grouped.get(row.booth)??[];
    values.push(row);
    grouped.set(row.booth,values);
  }
  return [...grouped.entries()].sort(([a],[b])=>order(a,b)).map(([id,cards])=>{
    return "<section><h2>"+escape(id)+"</h2>"+cards.map(cardLine).join("\n")+"</section>";
  });
}

export function printable(report:Intake,data:unknown) {
  const row=object(data,["title","request"]);
  const title=note(row.title,"title",100);
  const selected=request(row.request);
  const verified=sealCards(report,selected);
  const html=[cardHeading(title,selected.locale),...boothSections(verified.cards),"</body></html>",""].join("\n");
  const bytes=Buffer.byteLength(html);
  need(bytes<=12*1024*1024,"print_limit",0,"打印清单超过容量限制");
  return {html,title,selection:verified.find,printed:verified.cards.length,held:verified.held,seal:verified.seal,
    digest:createHash("sha256").update(html).digest("hex"),bytes};
}

export function comparePrint(report:Intake,data:unknown,observed:unknown){
  const manifest=object(observed,["digest","seal","printed"]);
  const saved=printable(report,data);
  need(checksum(manifest.digest)===saved.digest&&checksum(manifest.seal)===saved.seal&&manifest.printed===saved.printed,
    "print_receipt",0,"打印材料与原始展签登记不符");
  return {matched:true,labels:saved.printed,bytes:saved.bytes};
}

export function selectionLabels(raw:unknown){
  return list(raw,200,"selected").map(item=>{
    const row=object(item,["booth","source","lot"]);
    return [id(row.booth,"booth"),id(row.source,"source"),id(row.lot,"lot")].join("/");
  });
}

export function filterPrint(report:Intake,data:unknown,selection:unknown){
  const filter=selectionLabels(selection);
  const value=object(data,["title","request"]);
  const find=request(value.request);
  const verified=sealCards(report,find);
  const known=new Map(verified.cards.map(item=>[[item.booth,item.source,item.lot].join("/"),item]));
  need(new Set(filter).size===filter.length,"selection",0,"打印选择重复");
  const cards=filter.map((key,index)=>{
    const sample=known.get(key);
    need(sample,"selection",index,"该样品不在准印范围");
    return sample;
  });
  const title=note(value.title,"title",100);
  const html=[cardHeading(title,find.locale),...boothSections(cards),"</body></html>",""].join("\n");
  return {printed:cards.length,html,digest:createHash("sha256").update(html).digest("hex"),seal:verified.seal};
}

/** 续办只允许重发已证实未输出的纸张，待清点纸张绝不生成可交付打印件。 */
export function resumePrint(report:Intake,manifest:PrintManifest,papers:string[],titleText:string,
  states:Record<string,string>){
  const title=note(titleText,"title",100);
  const wanted=new Set(papers);
  need(wanted.size===papers.length,"paper",0,"续办纸张重复");
  const pages=manifest.pages.filter(page=>wanted.has(page.paper));
  need(pages.length===papers.length,"paper",0,"续办纸张不属于该清单");
  for(const page of pages){
    need(states[page.paper]==="blank","paper",0,
      "只有已证实未输出的纸张才能续打，待清点纸张须人工清点");
  }
  const cards=pages.map(page=>{
    const sample=report.ledger.get(page.source,page.booth,page.lot);
    need(sample,"paper",0,"纸张对应的展签已不在台账中");
    return {source:page.source,booth:page.booth,lot:page.lot,title:page.title,
      origin:page.origin,grams:page.grams,proof:sample.proof};
  });
  const html=[cardHeading(title,manifest.request.locale),...boothSections(cards),"</body></html>",""].join("\n");
  return {papers:pages.map(page=>page.paper),printed:cards.length,html,
    digest:createHash("sha256").update(html).digest("hex"),manifest:manifest.seal,version:manifest.version};
}
