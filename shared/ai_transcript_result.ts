// A display-only extraction from the owner's verified interactive run, not a task, source, or grant.
type Item = { task: string; owner?: string; requester?: string; due?: string | null; quote: string };
type Waiting = { item: string; owner?: string; requester?: string; due?: string | null; quote?: string };
export type HostedTranscriptResult = {
  run_id: string;
  source_title: string;
  source_revision: string;
  summary: string;
  decisions: string[];
  my_action_items: Item[];
  waiting_on_others: Waiting[];
  open_questions: string[];
};

// The frontend also refuses an unexpected DTO before rendering provider-derived text.
// Server canonicalization/receipt validation, not this shape check, establishes provenance.
export function isHostedTranscriptResult(value:unknown):value is HostedTranscriptResult {
 const record=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==="object"&&!Array.isArray(v);
 const text=(v:unknown):v is string=>typeof v==="string"&&v.length<=32768;
 const keys=(o:Record<string,unknown>,allowed:string[])=>Object.keys(o).every(k=>allowed.includes(k));
 const texts=(v:unknown)=>Array.isArray(v)&&v.length<=2000&&v.every(text);
 const items=(v:unknown,key:"task"|"item")=>Array.isArray(v)&&v.length<=2000&&v.every(x=>
  record(x)&&keys(x,[key,"owner","requester","due","quote"])&&text(x[key])&&
  (key==="task"?text(x.quote):x.quote===undefined||text(x.quote))&&
  (x.due===undefined||x.due===null||text(x.due))&&[x.owner,x.requester].every(s=>s===undefined||text(s)));
 return record(value)&&keys(value,["run_id","source_title","source_revision","summary","decisions","my_action_items","waiting_on_others","open_questions"])&&
 typeof value.run_id==="string"&&/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(value.run_id)&&
 [value.source_title,value.source_revision,value.summary].every(text)&&texts(value.decisions)&&texts(value.open_questions)&&items(value.my_action_items,"task")&&items(value.waiting_on_others,"item");
}
