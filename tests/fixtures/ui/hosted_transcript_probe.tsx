// Offline mounted interaction fixture. Bundle as TSX, execute in a DOM with network disabled.
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import { TRANSCRIPT_FIELDS } from "../../../shared/ai_preview";
import { bindAccount } from "../../../web/src/api";
import { TodayRunActions } from "../../../web/src/pages/today/TodayRunActions";
import { SAVED_TRANSCRIPT_BINDING } from "../../../web/src/pages/today/hooks/useHostedTranscript";
import { HostedAiRunner } from "../../../web/src/features/settings/HostedAiRunner";

async function check() {
  const owner = "user@example.invalid";
  bindAccount(owner);
  const root=createRoot(document.getElementById("root")!);
  const uid=(n:number)=>`00000000-0000-0000-0000-${String(n).padStart(12,"0")}`;
  let scenario="old", held="held", catalogCount=0;
  let currentRun=false, lossVisible=false, currentError=false;
  let pendingStart:string|null=null, exactPending=false, queuedBeforeCancel=false, cancelLoss=false;
  let promoteOnPendingRead=false, promoteOnExactRead=false;
  let releaseStatus: ((res: Response)=>void)|undefined, releaseStart: ((res: Response)=>void)|undefined;
  const predecessor=()=>Response.json({error:"hosted_predecessor_held",message:"secret diagnostic detail"},{status:409});
  const writes:string[]=[], reads:string[]=[];
  const status={v:1,stage:"transcript_extraction",runtime:"ready",reason:"ready",enrolled:true,repository:"fixture/test",release_tag:"v1",release_sha:"a".repeat(40)};
  const legacy={...status,enrolled:false,runtime:"off",reason:"runtime_off",repository:null,release_tag:null,release_sha:null};
  const view=()=>({id:uid(8),stage:"transcript_extraction",state:held});
  const classes=["transcripts","identity","project_vocabulary"];
  const route={name:"First",connection_id:uid(1),provider:"gemini",model:"fixture",protocol:"generate_content",position:0,status:"eligible",upstream_label:"Fixture",account_pool_label:"Test pool",possible_data_classes:classes,billing:"known_nonbillable",terms:"verified"};
  let qs:QueryClient;
  const exp=Date.now()+290000;
  window.fetch=async (input, init)=>{
    const url=String(input);
    if(init?.method==="POST")writes.push(url);else reads.push(url);
    if(url==="/api/ai/runner/status"){
      if(scenario==="old")return Response.json({error:"not_found"},{status:404});
      if(scenario==="failed")return Response.json({error:"unknown"},{status:503});
      if(scenario==="unauthorized")return Response.json({error:"signed_out"},{status:401});
      if(scenario==="deferred")return new Promise<Response>(resolve=>{releaseStatus=resolve;});
      if(scenario==="legacy")return Response.json(legacy);
      return Response.json(scenario==="paused"?{...status,runtime:"paused",reason:"unverified"}:status);
    }
    if(url==="/api/ai/transcripts"){
      catalogCount++;
      return Response.json({sources:scenario==="empty"?[]:[{id:"file",label:"Planning transcript"}],
        presets:[{id:uid(4),name:"Meetings"},{id:uid(6),name:"Alternate"}],
        bound_preset_id:scenario==="no-binding"?null:uid(4)});
    }
    if(url==="/api/ai/preview"){
      const body=JSON.parse(String(init?.body));
      ok(body.source_id==="file" && (scenario==="override"?body.preset_override_id===uid(6):!body.preset_override_id) && !body.model,"explicit preview target");
      const otherPreset=scenario==="override"||scenario==="binding-drift";
      const paid=scenario==="paid";
      return Response.json({source_id:"file",source_label:"Planning transcript",source_revision:"r1",stage:"transcript_extraction",context:"interactive",preset_id:otherPreset?uid(6):uid(4),preset_name:otherPreset?"Alternate":"Meetings",preset_revision:1,required_data_classes:classes,possible_fields:TRANSCRIPT_FIELDS,candidates:[{...route,...(paid?{billing:"paid",status:"paid_not_allowed"}:{})},{...route,name:"Second",connection_id:uid(2),position:1,billing:"paid",status:"paid_not_allowed"}],capability:paid?"no_eligible_routes":"ready_to_confirm",preview_id:paid?null:uid(5),expires_ms:paid?null:exp});
    }
    if(url==="/api/ai/consents"){
      const body=JSON.parse(String(init?.body));ok(body.paid===false && body.approved_connection_ids.length===1 && body.approved_connection_ids[0]===uid(1),"destination consent");
      if(scenario==="stale")return Response.json({error:"stale",message:"secret upstream"},{status:409});
      return Response.json({consent_id:scenario==="predecessor-after-done"?uid(10):uid(7),expires_ms:exp});
    }
    if(url==="/api/runs/with-ai/current"){
      if(currentError)return Response.json({error:"unknown"},{status:503});
      return Response.json({run:currentRun?view():null});
    }
    if(url===`/api/runs/with-ai/by-consent/${uid(7)}`)return Response.json({run:lossVisible?view():null});
    if(url==="/api/runs/with-ai/pending-start"){
      const before=pendingStart;
      if(promoteOnPendingRead){promoteOnPendingRead=false;pendingStart=null;currentRun=true;}
      return Response.json({pending_start_id:before});
    }
    if(url===`/api/runs/with-ai/pending-start/by-consent/${uid(7)}`){
      const before=exactPending?pendingStart:null;
      if(promoteOnExactRead){promoteOnExactRead=false;pendingStart=null;lossVisible=true;currentRun=true;}
      return Response.json({pending_start_id:before});
    }
    if(url===`/api/runs/with-ai/pending-start/${uid(9)}/cancel`){
      ok(init?.body===undefined&&init?.method==="POST","scoped pending cancellation");
      if(cancelLoss)throw Error("test secret upstream");
      pendingStart=null;
      if(queuedBeforeCancel){
        currentRun=true;return Response.json({cleared:false,run:view()});
      }
      return Response.json({cleared:true,run:null});
    }
    if(url==="/api/runs/with-ai"){
      if(scenario==="loss")throw Error("test secret upstream");
      if(scenario==="predecessor"||scenario==="predecessor-unavailable"){
        currentRun=true;currentError=scenario==="predecessor-unavailable";
        return predecessor();
      }
      if(scenario==="predecessor-late")return new Promise<Response>(resolve=>{releaseStart=resolve;});
      if(scenario==="predecessor-after-done"){
        ok(JSON.parse(String(init?.body)).consent_id===uid(10),"new start uses fresh consent, not the rejected one");
        return Response.json({created:true,run:{...view(),id:uid(11),state:"pending"}});
      }
      if(scenario==="generic-409")return Response.json({error:"hosted_run_held"},{status:409});
      if(scenario==="wrong-status")return Response.json({error:"hosted_predecessor_held"},{status:503});
      if(scenario==="wrong-code-type")return Response.json({error:["hosted_predecessor_held"]},{status:409});
      currentRun=true;
      return Response.json({created:true,run:view()});
    }
    if(url===`/api/runs/with-ai/${uid(8)}/cancel`){held="cancelled";return Response.json({run:{id:uid(8),stage:"transcript_extraction",state:"cancelled"}});}
    if(url===`/api/runs/with-ai/${uid(8)}`)return Response.json({run:{id:uid(8),stage:"transcript_extraction",state:held}});
    throw Error("Unexpected fixture egress");
  };
  let seq=0;
  function paint(s:string,reset=true){
    scenario=s;
    if(reset){writes.length=0;reads.length=0;catalogCount=0;currentRun=false;pendingStart=null;}
    seq++;
    qs=new QueryClient({defaultOptions:{queries:{retry:false,gcTime:0}}});
    const sync={owner,visible:true,request:{isPending:false,error:null,data:undefined},start:()=>{throw Error("sync shouldn't be clicked")},reset:()=>{}};
    root.render(<QueryClientProvider client={qs} key={seq}><MantineProvider><span data-scene={s} data-seq={seq}/><HostedAiRunner owner={owner}/><TodayRunActions latest={null} refreshing={false} onRefresh={()=>{throw Error("legacy must never be clicked")}} sync={sync as never}/></MantineProvider></QueryClientProvider>);
  }
  const tick=()=>new Promise(r=>setTimeout(r,15));
  async function until(f:()=>unknown){for(let i=0;i<100;i++){if(f())return;await tick();}throw Error("Timed out: "+String(f));}
  function ok(v:unknown,m:string){if(!v)throw Error(m);}
  const btn=(s:string)=>Array.from(document.querySelectorAll("button")).find(b=>b.textContent===s);
  async function click(s:string){await until(()=>btn(s)&&!btn(s)!.disabled);btn(s)!.click();await tick();}
  const select=(name:string)=>document.getElementById([...document.querySelectorAll("label")].find(l=>l.textContent?.startsWith(name))!.htmlFor) as HTMLSelectElement;
  async function begin(s:string){paint(s);await until(()=>document.querySelector('[data-scene]')?.getAttribute("data-scene")===s);await click("Run transcript with AI");await until(()=>document.querySelectorAll("select").length===2);ok(btn("Preview destinations")?.disabled,"no default transcript");}
  async function choose(s:string){
    await begin(s);
    const field=select("Transcript");field.focus();ok(document.activeElement===field,"keyboard focus");
    field.value="file";field.dispatchEvent(new Event("change",{bubbles:true}));await tick();
    const preset=select("One-run preset");
    ok(preset.value===""&&btn("Preview destinations")?.disabled,"no default preset after choosing a transcript");
    if(s==="no-binding"){
      ok(![...preset.options].some(o=>o.value===SAVED_TRANSCRIPT_BINDING),"missing binding is not inferred from presets");
      return;
    }
    ok([...preset.options].some(o=>o.value===SAVED_TRANSCRIPT_BINDING&&o.text==="Use saved binding: Meetings"),"saved option names the actual preset");
    preset.value=s==="override"?uid(6):SAVED_TRANSCRIPT_BINDING;
    preset.dispatchEvent(new Event("change",{bubbles:true}));
    await click("Preview destinations");
  }
  async function inspect(s:string){await choose(s);await until(()=>btn("Confirm destinations and data"));ok(writes.length===1,"preview does not consent/start");ok(document.body.textContent?.includes("at most two attempts per run")&&document.body.textContent?.includes("Your saved preset is unchanged"),"bounded fallback is disclosed before consent");}
  for(const s of ["old","failed","unauthorized"]){
    paint(s);await until(()=>document.querySelector('[data-scene]')?.getAttribute("data-scene")===s);
    await until(()=>document.body.textContent?.includes("AI availability could not be verified"));
    ok(!btn("Refresh")&&!btn("Run transcript with AI")&&catalogCount===0&&!!btn("Sync only"),"unknown enrollment must not expose legacy or hosted");
    ok(writes.length===0,"no writes for unknown enrollment");
  }
  paint("deferred");await until(()=>releaseStatus);
  ok(!btn("Refresh")&&!btn("Run transcript with AI")&&!!btn("Sync only"),"pending enrollment cannot expose legacy");
  scenario="legacy";releaseStatus!(Response.json(legacy));releaseStatus=undefined;
  await until(()=>btn("Refresh")&&!btn("Refresh")!.disabled);
  ok(!btn("Run transcript with AI")&&catalogCount===0,"only verified legacy opens legacy branch");
  scenario="deferred";const refetch=qs.invalidateQueries({queryKey:["hosted-runner"]});
  await until(()=>releaseStatus);await until(()=>!btn("Refresh"));
  releaseStatus!(Response.json({error:"unknown"},{status:503}));releaseStatus=undefined;await refetch;
  ok(!btn("Refresh"),"failed recheck does not reuse stale legacy status");
  paint("paused");await until(()=>btn("Transcript run status")&&!btn("Transcript run status")!.disabled);
  ok(!btn("Refresh")&&!btn("Run transcript with AI")&&!!btn("Sync only"),"no legacy fallback while paused");
  await click("Transcript run status");await until(()=>document.body.textContent?.includes("New transcript runs are unavailable"));
  ok(writes.length===0&&catalogCount===0,"read-only paused status");
  currentError=true;paint("fail-current");
  await until(()=>document.querySelector('[data-scene]')?.getAttribute("data-scene")==="fail-current");
  await click("Transcript run status");
  await until(()=>document.body.textContent?.includes("Transcript run status could not be verified"));
  ok(!btn("Preview destinations"),"no writes while current status is unknown");
  currentError=false;await click("Check status");await until(()=>btn("Load transcript choices"));
  ok(writes.length===0&&catalogCount===0,"retry run lookup is read-only");

  await begin("empty");ok(document.body.textContent?.includes("No eligible transcripts."),"empty");
  await choose("no-binding");ok(writes.length===0,"neutral without a real binding");
  await inspect("override");ok(document.body.textContent?.includes("Alternate"),"explicit named override");
  await choose("binding-drift");await until(()=>document.body.textContent?.includes("The selected preset changed"));
  ok(writes.length===1&&!btn("Confirm destinations and data")&&!btn("Start transcript run")&&!!btn("Load transcript choices"),"stale saved binding cannot be confirmed");
  await inspect("paid");ok(btn("Confirm destinations and data")?.disabled && !btn("Start transcript run"),"no paid calls");
  await inspect("stale");await click("Confirm destinations and data");await until(()=>document.querySelector('[role="alert"]'));ok(!btn("Start transcript run")&&!document.body.textContent?.includes("secret upstream"),"stale");
  for(const s of ["loss","cancel","ok"]){
    held="held";await inspect(s);await click("Confirm destinations and data");await until(()=>btn("Start transcript run"));ok(writes.length===2,"consent is not start");
    const start=btn("Start transcript run")!;start.focus();ok(document.activeElement===start,"focus start");start.click();start.click();
    if(s==="loss"){
      await until(()=>document.body.textContent?.includes("outcome unknown"));
      ok(!btn("Start transcript run")&&!document.body.textContent?.includes("secret upstream"),"loss stops replay");
      const discoveryCount=reads.filter(x=>x==="/api/runs/with-ai/current").length;
      await click("Check status");await until(()=>document.body.textContent?.includes("No run is confirmed"));
      ok(writes.length===3,"not found does not authorize a replay");
      // Navigate away and back while paused, with the original consent pointer only in tab memory.
      paint("paused",false);await until(()=>document.querySelector('[data-scene]')?.getAttribute("data-scene")==="paused");
      await click("Transcript run status");await until(()=>document.body.textContent?.includes("outcome unknown"));
      ok(reads.filter(x=>x==="/api/runs/with-ai/current").length===discoveryCount,"no latest-run attribution to lost ACK");
      lossVisible=false;pendingStart=uid(9);exactPending=true;
      await click("Check status");await until(()=>btn("Cancel unqueued start"));
      ok(reads.filter(x=>x===`/api/runs/with-ai/by-consent/${uid(7)}`).length===2,"both recovery checks used exact consent only");
      ok(reads.filter(x=>x===`/api/runs/with-ai/pending-start/by-consent/${uid(7)}`).length===2,"unqueued recovery used exact consent only");
      await click("Cancel unqueued start");
      ok(writes.length===3,"queued ambiguity needs explicit cancellation confirmation");
      cancelLoss=true;
      await click("Confirm unqueued cancellation");
      await until(()=>document.body.textContent?.includes("Cancellation is not confirmed"));
      ok(btn("Cancel unqueued start")?.disabled&&!btn("Start transcript run"),"lost cancellation does not authorize retry or a new start");
      await click("Check status");await until(()=>btn("Cancel unqueued start")&&!btn("Cancel unqueued start")!.disabled);
      await click("Cancel unqueued start");cancelLoss=false;queuedBeforeCancel=true;
      await click("Confirm unqueued cancellation");
      await until(()=>document.body.textContent?.includes("This action did not cancel the run."));
      ok(document.body.textContent?.includes("Transcript run: held")&&!!btn("Cancel this run"),"queue winner needs separate cancellation");
      ok(writes.length===5&&writes.slice(-2).every(x=>x===`/api/runs/with-ai/pending-start/${uid(9)}/cancel`),"only explicit cancellation after authoritative check");
      queuedBeforeCancel=false;exactPending=false;continue;
    }
    else if(s==="cancel"){
      await until(()=>document.body.textContent?.includes("Transcript run: held"));
      scenario="paused";await qs.invalidateQueries({queryKey:["hosted-runner"]});
      await click("Cancel this run");ok(writes.length===3,"cancel requires confirmation");
      await click("Confirm cancellation");await until(()=>document.body.textContent?.includes("Transcript run: cancelled"));ok(writes.length===4&&writes[3]===`/api/runs/with-ai/${uid(8)}/cancel`,"paused authenticated cancellation");continue;
    }
    else{await until(()=>document.body.textContent?.includes("Transcript run: held"));held="complete";await click("Check status");await until(()=>document.body.textContent?.includes("Transcript run: complete"));}
    ok(writes.length===3 && writes.join(",")==="/api/ai/preview,/api/ai/consents,/api/runs/with-ai","exactly one start, no fallback");
  }
  currentRun=true;held="running";paint("paused",false);
  await until(()=>document.querySelector('[data-scene]')?.getAttribute("data-scene")==="paused");
  await click("Transcript run status");await until(()=>document.body.textContent?.includes("Transcript run: running"));
  ok(!btn("Start transcript run")&&writes.length===3,"authenticated latest current run restored after remount while paused");
  paint("paused");pendingStart=uid(9);held="complete";currentRun=true;
  await until(()=>document.querySelector('[data-seq]')?.getAttribute("data-seq")===String(seq));
  await until(()=>writes.length===0&&btn("Transcript run status")&&!btn("Transcript run status")!.disabled);
  await click("Transcript run status");await until(()=>btn("Cancel unqueued start"));
  ok(!document.body.textContent?.includes("Transcript run: complete"),"an unqueued start takes priority over an old terminal run");
  await click("Cancel unqueued start");ok(writes.length===0,"old terminal run does not bypass confirm");
  await click("Confirm unqueued cancellation");
  await until(()=>document.body.textContent?.includes("Cancelled the unqueued start"));
  ok(writes.length===1&&writes[0]===`/api/runs/with-ai/pending-start/${uid(9)}/cancel`,"paused unqueued cancellation only");
  paint("handoff");held="running";pendingStart=uid(9);promoteOnPendingRead=true;
  await until(()=>document.querySelector('[data-scene]')?.getAttribute("data-scene")==="handoff");
  await click("Transcript run status");await until(()=>document.body.textContent?.includes("Transcript run: running"));
  ok(reads.indexOf("/api/runs/with-ai/pending-start")<reads.indexOf("/api/runs/with-ai/current")&&writes.length===0,
    "Workspace pending is read before Control current; handoff cannot disappear");
  lossVisible=false;held="held";
  await inspect("loss");await click("Confirm destinations and data");await click("Start transcript run");
  await until(()=>document.body.textContent?.includes("outcome unknown"));
  exactPending=true;pendingStart=uid(9);promoteOnExactRead=true;
  await click("Check status");await until(()=>document.body.textContent?.includes("Transcript run: held"));
  ok(reads.indexOf(`/api/runs/with-ai/pending-start/by-consent/${uid(7)}`)<reads.indexOf(`/api/runs/with-ai/by-consent/${uid(7)}`)
    && writes.length===3&&!btn("Cancel unqueued start"),"exact handoff recovered without replay");
  const countReads=(path:string)=>reads.filter(r=>r===path).length;
  const currentPath="/api/runs/with-ai/current";
  const exactPath=`/api/runs/with-ai/by-consent/${uid(7)}`;
  const noNewRun="No new transcript run was started.";
  for(const s of ["predecessor","predecessor-unavailable"]){
    held="held";
    await inspect(s);await click("Confirm destinations and data");
    const priorReads=countReads(currentPath);
    const pendingPath="/api/runs/with-ai/pending-start";
    const priorPending=countReads(pendingPath);
    await click("Start transcript run");
    await until(()=>document.body.textContent?.includes(noNewRun));
    await tick();
    ok(!btn("Start transcript run")&&!!btn("Check status")&&writes.length===3&&countReads(exactPath)===0
      && countReads(currentPath)===priorReads&&countReads(pendingPath)===priorPending,
      "definite rejection waits for Check status without performing potentially mutating recovery reads");
    await click("Check status");
    if(s==="predecessor-unavailable"){
      await until(()=>document.body.textContent?.includes("The previous run’s status could not be verified."));
      ok(!btn("Preview destinations")&&!btn("Cancel this run")&&countReads(currentPath)===priorReads+1,
        "one failed explicit lookup; no preview/cancel while prior status unavailable");
      currentError=false;await click("Check status");
    }
    await until(()=>document.body.textContent?.includes("Transcript run: held"));
    await tick();
    const checks=s==="predecessor-unavailable"?2:1;
    ok(!!btn("Cancel this run")&&writes.length===3&&countReads(exactPath)===0
      && countReads(currentPath)===priorReads+checks&&countReads(pendingPath)===priorPending+checks
      && !document.body.textContent?.includes("secret diagnostic"),"one lookup pair per explicit check; no background reconcile, cancel or replay");
    if(s==="predecessor"){
      held="complete";await click("Check status");await until(()=>btn("Done"));await click("Done");
      await until(()=>!btn("Done")&&btn("Run transcript with AI"));
      scenario="predecessor-after-done";
      await click("Run transcript with AI");await until(()=>document.querySelectorAll("select").length===2);
      const source=select("Transcript"), preset=select("One-run preset");
      ok(!source.value&&!preset.value&&writes.length===3,"finish frees new explicit choices, never starts another run");
      source.value="file";source.dispatchEvent(new Event("change",{bubbles:true}));
      preset.value=SAVED_TRANSCRIPT_BINDING;preset.dispatchEvent(new Event("change",{bubbles:true}));
      await click("Preview destinations");await click("Confirm destinations and data");
      await click("Start transcript run");
      await until(()=>document.body.textContent?.includes(`Run ID: ${uid(11)}`));
      ok(writes.length===6&&writes.filter(x=>x==="/api/runs/with-ai").length===2,
        "fresh preview, fresh consent and one new explicit POST work on the same mounted page");
    }
  }
  await inspect("predecessor-late");await click("Confirm destinations and data");await click("Start transcript run");await until(()=>releaseStart);
  paint("paused",false);await until(()=>document.querySelector('[data-seq]')?.getAttribute("data-seq")===String(seq));
  await click("Transcript run status");await until(()=>document.body.textContent?.includes("outcome unknown"));
  currentRun=true;
  const beforeLate=countReads(currentPath);
  releaseStart!(predecessor());await tick();
  ok(countReads(currentPath)===beforeLate,"late predecessor refusal still does not reconcile without explicit intent");
  await click("Check status");
  await until(()=>document.body.textContent?.includes("Transcript run: held")&&document.body.textContent?.includes(noNewRun));
  ok(countReads(currentPath)===beforeLate+1,"one explicit predecessor lookup after remount");
  ok(writes.length===3&&countReads(exactPath)===0,"late known pre-start rejection survives route remount and pause");
  for(const s of ["generic-409","wrong-status","wrong-code-type"]){
    lossVisible=false;await inspect(s);await click("Confirm destinations and data");
    const priorReads=countReads(currentPath);await click("Start transcript run");
    await until(()=>document.body.textContent?.includes("outcome unknown"));
    await click("Check status");await until(()=>document.body.textContent?.includes("No run is confirmed"));
    ok(writes.length===3&&countReads(currentPath)===priorReads&&countReads(exactPath)===1,"other responses are ambiguous exact-only, no replay");
    lossVisible=true;await click("Check status");await until(()=>document.body.textContent?.includes("Transcript run: held"));
  }
  root.unmount();
}
check().then(()=>{document.documentElement.dataset.result="pass";}).catch(e=>{document.documentElement.dataset.result="fail";document.documentElement.dataset.reason=String(e);});
