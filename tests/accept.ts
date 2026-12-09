import assert from "node:assert/strict";
import { execFileSync,spawnSync } from "node:child_process";
import { readFile,appendFile,writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { temporary } from "./support.js";

const cli=fileURLToPath(new URL("../src/cli.js",import.meta.url));
const command=(...args:string[])=>JSON.parse(execFileSync(process.execPath,[cli,...args],{encoding:"utf8"}));
const fail=(...args:string[])=>{
  const run=spawnSync(process.execPath,[cli,...args],{encoding:"utf8"});
  assert.equal(run.status,2);
  return JSON.parse(run.stderr);
};
const scope=["--scope","samples/scope.json"];
const sha=(...parts:string[])=>createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const paperReceipt=(station:string,paper:string,state:"blank"|"printed",stamp?:string)=>
  "\x1e"+JSON.stringify({kind:"paper-receipt",station,at:"2026-12-09",paper,state,
    stamp:stamp??sha(station,paper,state)})+"\n";
await temporary(async dir=>{
  assert.ok(command("--help").commands.includes("review"));
  const target=join(dir,"sequence");
  const source=[...scope,"--file",target];
  const encoded=command("encode",...scope,"--entries","samples/entries.json","--output",target);
  assert.equal(encoded.receipts,4);
  assert.equal(encoded.bytes,(await readFile(target)).length);
  assert.equal(command("compare",...source,"--widths","1,13,5000").same,true);
  const issued=command("review",...source,"--request","samples/request.json","--chunk","1");
  assert.equal(issued.passing.length,3);
  const proof=join(dir,"proof");
  const receipt=command("seal",...source,"--request","samples/request.json","--output",proof);
  assert.equal(receipt.cards.length,3);
  assert.equal(command("verify",...source,"--certificate",proof).valid,true);
  const raw=command("lot",...source,"--source","Board","--booth","Main","--lot","T1");
  assert.equal(raw.documents.length,2);
  assert.equal(JSON.parse(raw.documents[1].text).type,"withdraw");
  const where=command("locate",...source,"--from",String(raw.item.proof.body.from),"--to",String(raw.item.proof.body.to));
  assert.equal(where[0].batch,"Open");
  const tally=command("reconcile",...source,"--survey","samples/survey.json");
  assert.equal(tally.counts.match,1);
  assert.equal(tally.counts.short,1);
  const closing=join(dir,"close");
  command("close-receiving",...source,"--expected","samples/expected.json","--output",closing);
  assert.equal(command("verify-receiving",...source,"--expected","samples/expected.json","--proof",closing).entries,3);
  await appendFile(target,"\x1e{\"type\":");
  const review=command("inspect",...source,"--salvage","yes","--chunk","1");
  assert.equal(review.failure.code,"truncated");
  assert.equal(review.accepted,3);
  const failed=spawnSync(process.execPath,[cli,"seal",...source,"--request","samples/request.json"],{encoding:"utf8"});
  assert.equal(failed.status,2);
  assert.equal(JSON.parse(failed.stderr).code,"truncated");
  console.log("声明流、现场许可、签样复算、盘点、原件出处和坏尾诊断均通过");
});

await temporary(async dir=>{
  const sequence=join(dir,"sequence");
  const source=[...scope,"--file",sequence];
  command("encode",...scope,"--entries","samples/entries.json","--output",sequence);
  const layout=join(dir,"layout");
  await writeFile(layout,JSON.stringify({title:"整套",request:JSON.parse(await readFile("samples/request.json","utf8"))}));
  const manifest=join(dir,"manifest");
  const made=command("print-manifest",...source,"--layout",layout,"--output",manifest);
  assert.equal(made.pages,3);
  assert.equal(command("manifest-verify",...source,"--manifest",manifest).valid,true);
  const j0=join(dir,"j0"),j1=join(dir,"j1"),j2=join(dir,"j2"),j3=join(dir,"j3");
  command("job-open","--manifest",manifest,"--job","Run1","--at","2026-12-09","--output",j0);
  const opened=command("job-assign","--job",j0,"--station","PrinterA","--at","2026-12-09","--output",j1);
  assert.equal(opened.counts.unknown,3);
  const inbox=join(dir,"inbox");
  await writeFile(inbox,paperReceipt("PrinterA","P0001","printed")+paperReceipt("PrinterA","P0002","blank"));
  const after=command("job-receipts","--job",j1,"--inbox",inbox,"--output",j2);
  assert.deepEqual(after.overview.resume,["P0002"]);
  assert.equal(after.overview.sets.find((row:{set:string})=>row.set==="S002").status,"recount");
  // 待清点套件不能交付
  assert.equal(fail("job-deliver","--job",j2,"--set","S002","--at","2026-12-09","--output",join(dir,"x")).code,"recount");
  // 待清点纸张拿不到续打件
  assert.equal(fail("job-resume","--job",j2,"--papers","P0003","--title","x",...source,
    "--output",join(dir,"y")).code,"paper");
  // 无关且齐备的套件照常交付
  const delivered=command("job-deliver","--job",j2,"--set","S001","--at","2026-12-09","--output",j3);
  assert.ok(delivered.seal);
  const audit=command("job-audit","--job",j3,"--paper","P0001");
  assert.equal(audit.delivered.set,"S001");
  assert.equal(audit.version,made.version);
  console.log("掉线续印、分段补报、待清点拦截与班后纸张核对均通过");
});
