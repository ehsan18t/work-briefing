// Offline mounted Settings fixture. Bundle as TSX, run in a DOM with network disabled.
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import type { Me } from "../../../shared/types";
import { bindAccount } from "../../../web/src/api";
import { Runner } from "../../../web/src/features/settings/Runner";

async function check() {
  const owner = "owner@example.invalid";
  const root = createRoot(document.getElementById("root")!);
  const doc = "Doc_1-Z";
  const m = { user: { email: owner }, runner: null, upstream: "example/runner" } as Me;
  const status = { v: 1, stage: "transcript_extraction", runtime: "paused", reason: "unverified", enrolled: true,
    repository: null, release_tag: null, release_sha: null };
  let scenario = "", outcome = "";
  let seq = 0, posts = 0, reads = 0;
  let releaseGet: ((r:Response)=>void)|undefined, releasePost: ((r:Response)=>void)|undefined;
  let query: QueryClient;

  bindAccount(owner);
  window.fetch = async (path, init) => {
    if (path === "/api/ai/runner/status" && init?.method === "GET") {
      reads++;
      if (scenario === "deferred") return new Promise<Response>(resolve=>{releaseGet=resolve;});
      if (scenario === "legacy") return Response.json({ ...status, enrolled: false, runtime: "off", reason: "runtime_off", transcript_verification: true });
      if (scenario === "old") return Response.json({ ...status });
      if (scenario === "404" || scenario === "503") return Response.json({ message: "secret status" }, { status: Number(scenario) });
      if (scenario === "off") return Response.json({ ...status, runtime: "off", reason: "runtime_off", transcript_verification: true });
      return Response.json({ ...status, transcript_verification: true });
    }
    if (path === "/api/ai/transcripts/verify" && init?.method === "POST") {
      posts++;
      ok(init?.body === JSON.stringify({source_id:doc}), "only normalized ID sent");
      ok(init.redirect === "error" && init.credentials === "same-origin", "same-origin without redirects");
      const h = new Headers(init.headers);
      ok(h.get("X-Briefing-Account") === owner && h.get("X-Requested-With") === "briefing", "owner and CSRF");
      if(outcome === "delayed") return new Promise<Response>(resolve=>{releasePost=resolve;});
      if(outcome === "denied") return Response.json({ message: "secret token" }, { status: 403 });
      if(outcome === "loss") throw Error("secret upstream");
      return Response.json({ status: "not_verifiable" });
    }
    throw Error("Unexpected fixture request");
  };

  function paint(s:string) {
    scenario=s; seq++; posts=0; reads=0; releaseGet=undefined;
    query=new QueryClient({defaultOptions:{queries:{retry:false,gcTime:0}}});
    root.render(<QueryClientProvider client={query} key={seq}><MantineProvider><span data-scene={seq}/><Runner m={m}/></MantineProvider></QueryClientProvider>);
  }
  const tick=()=>new Promise(r=>setTimeout(r,15));
  async function until(f:()=>unknown){for(let i=0;i<100;i++){if(f())return;await tick();}throw Error("Timed out: "+String(f));}
  function ok(v:unknown,m:string){if(!v)throw Error(m);}
  const btn=()=>[...document.querySelectorAll("button")].find(b=>b.textContent==="Verify transcript");
  const field=()=> {
    const label=[...document.querySelectorAll("label")].find(l=>l.textContent==="Google Docs transcript");
    return label ? document.getElementById(label.htmlFor) as HTMLInputElement : null;
  };
  async function entered(text:string){
    const e=field()!;
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,"value")!.set!.call(e,text);
    e.dispatchEvent(new Event("input",{bubbles:true}));
    await tick();
  }
  for(const s of ["legacy","old","404","503"]){
    paint(s);await until(()=>reads===1);await tick();
    ok(!btn()&&!field()&&posts===0,"unadvertised, legacy or unavailable setup hidden");
  }
  paint("deferred");await until(()=>releaseGet);
  ok(!btn()&&!field()&&posts===0,"pending enrollment cannot expose a write");
  releaseGet!(Response.json({ ...status, transcript_verification: true }));
  await until(()=>btn()&&field());
  ok([...document.querySelectorAll("button")].filter(b=>b.textContent==="Verify transcript").length===1,"one mounted Settings affordance");
  ok(btn()!.disabled&&posts===0,"paused setup waits for explicit input");
  field()!.focus();
  ok(document.activeElement===field() && !!field()!.getAttribute("aria-describedby"),"accessible focus and description");
  for(const raw of ["../wrong","https://docs.google.com/document/d/Doc_1-Z/edit?usp=sharing","https://docs.google.com.example.invalid/document/d/Doc_1-Z/edit"]){
    await entered(raw);
    ok(btn()!.disabled&&posts===0,"invalid input makes no request");
  }
  await entered("https://docs.google.com/document/d/Doc_1-Z/edit");
  await until(()=>!btn()!.disabled);
  field()!.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true}));
  await tick();ok(posts===0,"typing, paste and implicit Enter never verify");
  scenario="deferred";releaseGet=undefined;
  const checkAgain=query.invalidateQueries({queryKey:["hosted-runner"]});
  btn()!.click();
  await until(()=>releaseGet&&btn()!.disabled);
  btn()!.click();ok(posts===0,"stale capability cannot submit during recheck, even before render");
  releaseGet!(Response.json({ ...status, transcript_verification: true }));
  await checkAgain;await until(()=>!btn()!.disabled);
  outcome="delayed";const go=btn()!;go.focus();go.click();go.click();
  await until(()=>releasePost);
  ok(posts===1&&btn()!.disabled,"one explicit submit while response pending");
  releasePost!(Response.json({ status: "verified" }));
  await until(()=>document.querySelector('[role="status"]')?.textContent?.includes("Transcript verified."));
  ok(posts===1 && field()!.value==="" && !document.body.textContent?.includes(doc),"redacted positive receipt, no retry");
  for(const next of ["negative","denied","loss"]){
    outcome=next;await entered(doc);await until(()=>!btn()!.disabled);
    const before=posts;btn()!.click();
    await until(()=>document.querySelector('[role="status"]')?.textContent?.includes("Transcript could not be verified."));
    await tick();
    ok(posts===before+1&&!document.body.textContent?.includes("secret"),"same redacted response and no retry");
  }
  paint("off");await until(()=>document.querySelector('[data-scene]')?.getAttribute("data-scene")===String(seq)&&!!btn());
  ok(posts===0&&btn()!.disabled,"positively enrolled setup is visible with dispatch off");
  root.unmount();bindAccount("");
}
check().then(()=>{document.documentElement.dataset.result="pass";}).catch(e=>{
  document.documentElement.dataset.result="fail";document.documentElement.dataset.reason=String(e);
});
