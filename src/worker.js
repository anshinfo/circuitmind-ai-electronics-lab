// CircuitMind — Cloudflare Worker: static assets + secure AI proxy.
// Primary: Google Gemini (secret GEMINI_API_KEY, free tier, vision-capable
// Flash models). Fallback: OpenRouter free models (secret OPENROUTER_API_KEY).
// Keys are server-side only, never sent to browser, never in code.
const OR = "https://openrouter.ai/api/v1";
const DEFAULT_MODEL = "openrouter/free";
const hits = new Map();
function rate(ip){const n=Date.now(),a=(hits.get(ip)||[]).filter(t=>n-t<60000);a.push(n);hits.set(ip,a);return a.length<=12}
function json(o,s=200){return new Response(JSON.stringify(o),{status:s,headers:{"content-type":"application/json","cache-control":"no-store"}})}
class AIError extends Error{constructor(msg,code,status,retryAfter){super(msg);this.code=code;this.status=status;this.retryAfter=retryAfter}}
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const BUSY="AI services are temporarily unavailable. Your uploaded components are saved. Please try again shortly.";
function logDiag(o){try{console.log(JSON.stringify({event:"ai_attempt",...o}))}catch{}}
async function orOnce(env,model,body,timeout){
  const c=new AbortController();const t=setTimeout(()=>c.abort(),timeout);const t0=Date.now();
  try{
    const r=await fetch(OR+"/responses",{method:"POST",signal:c.signal,
      headers:{Authorization:`Bearer ${env.OPENROUTER_API_KEY}`,"content-type":"application/json","HTTP-Referer":"https://circuitmind.anshpatel4090.workers.dev","X-Title":"CircuitMind"},
      body:JSON.stringify({model,...body})});
    const txt=await r.text();let data;try{data=JSON.parse(txt)}catch{data={}}
    const msg=data?.error?.message||"";
    if(!r.ok){
      const ra=parseFloat(r.headers.get("retry-after")||"");
      let code="provider_error";
      if(r.status===429)code="rate_limited";
      else if(r.status===401||r.status===403)code="auth";
      else if(r.status>=500||r.status===408)code="provider_unavailable";
      else if(/no endpoints|not.*support|unsupported|model.*not found|invalid model/i.test(msg))code="model_unsupported";
      else if(r.status===400||r.status===404||r.status===422)code="invalid_request";
      logDiag({model,status:r.status,category:code,duration_ms:Date.now()-t0});
      throw new AIError(msg||("OpenRouter "+r.status),code,r.status,isFinite(ra)?ra:null);
    }
    logDiag({model,status:r.status,category:"ok",duration_ms:Date.now()-t0});
    return data;
  }catch(e){
    if(e instanceof AIError)throw e;
    const code=e.name==="AbortError"?"timeout":"network";
    logDiag({model,status:0,category:code,duration_ms:Date.now()-t0});
    throw new AIError(code==="timeout"?"request timed out":"network error",code,0,null);
  }finally{clearTimeout(t)}
}
const RETRYABLE=new Set(["rate_limited","provider_unavailable","timeout","network","model_unsupported","bad_output"]);
async function orFallback(env,models,body,timeout,validate){
  const tried=[];let last;
  const list=[...new Set(models)].slice(0,6);
  for(let i=0;i<list.length;i++){
    const model=list[i];tried.push(model);
    try{
      const data=await orOnce(env,model,body,timeout);
      const out=validate(data); // throws AIError bad_output on invalid JSON / empty
      return {model,out,attempts:tried.length,models_tried:tried};
    }catch(e){
      last=e;
      logDiag({model,status:e.status||0,category:e.code||"error",attempt:i+1,will_retry:RETRYABLE.has(e.code)&&i<list.length-1});
      if(e.code==="auth")throw new AIError("AI is not configured correctly on the server. Please contact the site owner.","auth",401);
      if(!RETRYABLE.has(e.code))throw e;
      if(i<list.length-1){
        // Respect Retry-After when short; otherwise move to next model instead of blocking.
        let wait=Math.min(4000,600*Math.pow(2,i))+Math.random()*400;
        if(e.retryAfter!=null&&e.retryAfter<=3)wait=Math.max(wait,e.retryAfter*1000);
        await sleep(wait);
      }
    }
  }
  const ra=last&&last.retryAfter!=null?Math.ceil(last.retryAfter):30;
  throw new AIError(BUSY,"ai_busy",503,ra);
}

// ---- Google Gemini (primary, free tier) ----
const GEMINI="https://generativelanguage.googleapis.com/v1beta/models/";
const GEMINI_DEFAULT="gemini-2.5-flash-lite";
async function geminiOnce(env,model,prompt,images,maxTokens,timeout){
  const c=new AbortController();const t=setTimeout(()=>c.abort(),timeout);const t0=Date.now();
  const parts=[{text:prompt}];
  for(const u of images||[]){const m=u.match(/^data:(image\/(?:jpeg|png|webp));base64,(.+)$/);
    if(m)parts.push({inline_data:{mime_type:m[1],data:m[2]}})}
  try{
    const r=await fetch(GEMINI+encodeURIComponent(model)+":generateContent",{method:"POST",signal:c.signal,
      headers:{"x-goog-api-key":env.GEMINI_API_KEY,"content-type":"application/json"},
      body:JSON.stringify({contents:[{parts}],
        generationConfig:{maxOutputTokens:maxTokens,responseMimeType:"application/json"}})});
    const txt=await r.text();let data;try{data=JSON.parse(txt)}catch{data={}}
    if(!r.ok){
      const msg=data?.error?.message||"";
      const ra=parseFloat(r.headers.get("retry-after")||"");
      let code="provider_error";
      if(r.status===429)code="rate_limited";
      else if(r.status===401||r.status===403||/api key/i.test(msg))code="auth";
      else if(r.status>=500||r.status===408)code="provider_unavailable";
      else if(r.status===404||/not found|not supported/i.test(msg))code="model_unsupported";
      else if(r.status===400||r.status===422)code="invalid_request";
      logDiag({provider:"gemini",model,status:r.status,category:code,duration_ms:Date.now()-t0});
      throw new AIError(msg||("Gemini "+r.status),code,r.status,isFinite(ra)?ra:null);
    }
    logDiag({provider:"gemini",model,status:r.status,category:"ok",duration_ms:Date.now()-t0});
    const cand=data.candidates?.[0];
    if(cand?.finishReason==="SAFETY"||data.promptFeedback?.blockReason)
      throw new AIError("The AI declined this request. Try a clearer photo.","refusal",422);
    const text=(cand?.content?.parts||[]).map(x=>x.text||"").join("");
    if(!text)throw new AIError("no usable output","bad_output",502);
    return text;
  }catch(e){
    if(e instanceof AIError)throw e;
    const code=e.name==="AbortError"?"timeout":"network";
    logDiag({provider:"gemini",model,status:0,category:code,duration_ms:Date.now()-t0});
    throw new AIError(code==="timeout"?"request timed out":"network error",code,0,null);
  }finally{clearTimeout(t)}
}
function geminiModels(env){
  const configured=String(env.GEMINI_MODELS||"").split(",").map(x=>x.trim()).filter(Boolean);
  return [...new Set([env.GEMINI_MODEL||GEMINI_DEFAULT,...configured,
    "gemini-2.5-flash-lite","gemini-2.5-flash","gemini-2.0-flash"])];
}
// Unified: Gemini first (if key), then OpenRouter free fallback (if key).
async function callAI(env,{prompt,images=[],maxTokens=2000,timeout=60000,vision=false,validate}){
  const tried=[];let last;
  const attempt=async(provider,model,fn)=>{
    tried.push(provider+":"+model);
    const text=await fn();
    return validate(parseJSON(text)); // throws bad_output
  };
  if(env.GEMINI_API_KEY){
    for(const model of geminiModels(env)){
      try{const out=await attempt("gemini",model,
        ()=>geminiOnce(env,model,prompt,images,maxTokens,timeout));
        return {provider:"gemini",model,out,attempts:tried.length,models_tried:tried};
      }catch(e){last=e;
        logDiag({provider:"gemini",model,status:e.status||0,category:e.code||"error"});
        if(e.code==="refusal")throw e;
        if(!RETRYABLE.has(e.code)&&e.code!=="auth")throw e;
        await sleep(500+Math.random()*400);
      }
    }
  }
  if(env.OPENROUTER_API_KEY){
    const models=await candidates(env,vision);
    const content=vision?[{type:"input_text",text:prompt},
      ...images.map(u=>({type:"input_image",image_url:u}))]:null;
    const body=vision?{input:[{role:"user",content}],max_output_tokens:maxTokens}
      :{input:prompt,max_output_tokens:maxTokens};
    try{
      const res=await orFallback(env,models,body,timeout,
        d=>validate(parseJSON(extractText(d))));
      return {provider:"openrouter",model:res.model,out:res.out,
        attempts:tried.length+res.attempts,
        models_tried:[...tried,...res.models_tried.map(m=>"openrouter:"+m)]};
    }catch(e){last=e;if(e.code==="refusal")throw e}
  }
  if(last&&last.code==="auth"&&!env.OPENROUTER_API_KEY)
    throw new AIError("AI is not configured correctly on the server. Please contact the site owner.","auth",401);
  throw new AIError(BUSY,"ai_busy",503,last&&last.retryAfter?Math.ceil(last.retryAfter):30);
}
function extractText(d){
  if(typeof d.output_text==="string"&&d.output_text)return d.output_text;
  if(Array.isArray(d.output))for(const o of d.output){
    if(o.type==="refusal")throw new AIError("The AI declined this request. Try a clearer photo.","refusal",422);
    for(const c of (o.content||[])){
      if(c.type==="refusal")throw new AIError("The AI declined this request. Try a clearer photo.","refusal",422);
      if(typeof c.text==="string"&&c.text)return c.text;
    }
  }
  const chat=d.choices?.[0]?.message?.content;
  if(typeof chat==="string"&&chat)return chat;
  throw new AIError("no usable output","bad_output",502);
}
function parseJSON(t){
  const s=String(t).replace(/```json|```/g,"").trim();
  const i=s.indexOf("{"),j=s.lastIndexOf("}");
  if(i<0||j<0)throw new AIError("invalid JSON","bad_output",502);
  try{return JSON.parse(s.slice(i,j+1))}catch{throw new AIError("invalid JSON","bad_output",502)}
}
const str=(v,n)=>String(v??"").slice(0,n);
const strArr=(v,n=12)=>Array.isArray(v)?v.slice(0,n).map(x=>str(x,300)):[];
const CATS=["microcontroller","sensor","motor","display","led","passive","communication","power","robotics","accessory"];

const VISION_PROMPT=`You are an expert electronics component identification assistant for students and makers.
Examine the uploaded photograph(s) carefully. Identify visible electronic components, development boards, modules, sensors, actuators, connectors and accessories.
For every component return name, likely model/part, category, estimated quantity, confidence 0-1, visual evidence, main function in simple friendly words, and notes (important specs only if confidently identifiable).
Distinguish confirmed from uncertain. Do not invent models, specs or quantities. If unreliable, mark unknown/uncertain and ask a follow-up question. Do not assume similar modules are interchangeable.`;

let catCache={at:0,vision:[],text:[]};
const isFreeId=id=>id==="openrouter/free"||String(id).endsWith(":free");
async function catalogue(){
  if(catCache.at&&Date.now()-catCache.at<600000)return catCache;
  try{
    const r=await fetch(OR+"/models");const d=await r.json();
    const zero=v=>v==="0"||v===0||v==="0.0";
    const free=(d.data||[]).filter(m=>{
      const p=m.pricing||{},a=m.architecture||{};
      const inp=a.input_modalities||[],out=a.output_modalities||["text"];
      return isFreeId(m.id)&&(zero(p.prompt)&&zero(p.completion)||String(m.id).endsWith(":free"))
        &&out.includes("text")&&inp.includes("text")});
    const pref=id=>{const k=["nemotron-3.5-super-vl","gemma-4-31b","gemma-4-26b","nemotron-3-nano-omni","particle-1","glm","nemotron-3-ultra","intellect"];
      const i=k.findIndex(x=>id.includes(x));return i<0?99:i};
    const byPref=(a,b)=>pref(a)-pref(b);
    catCache={at:Date.now(),
      vision:free.filter(m=>(m.architecture.input_modalities||[]).includes("image")).map(m=>m.id).sort(byPref),
      text:free.map(m=>m.id).sort(byPref)};
  }catch(e){logDiag({model:"catalogue",status:0,category:"catalogue_failed"})}
  return catCache;
}
async function candidates(env,vision){
  const cat=await catalogue();
  const configured=String(vision?env.OPENROUTER_VISION_MODELS||"":env.OPENROUTER_TEXT_MODELS||"")
    .split(",").map(x=>x.trim()).filter(Boolean);
  const primary=env.OPENROUTER_MODEL||DEFAULT_MODEL;
  // Free only: never silently use a paid model, even if misconfigured.
  let list=[...configured,...(vision?cat.vision:cat.text)].filter(isFreeId);
  if(vision)list=list.filter(id=>cat.vision.includes(id)||configured.includes(id)&&isFreeId(id));
  if(primary!==DEFAULT_MODEL&&isFreeId(primary)&&(!vision||cat.vision.includes(primary)))list.unshift(primary);
  list.push(DEFAULT_MODEL); // router last
  return [...new Set(list)];
}
async function analyze(env,body){
  const imgs=body.images||[];
  if(!Array.isArray(imgs)||!imgs.length||imgs.length>4)throw new Error("Send 1-4 images");
  for(const im of imgs){
    if(typeof im!=="string"||!/^data:image\/(jpeg|png|webp);base64,/.test(im))throw new Error("Only JPG/PNG/WEBP data URLs");
    if(im.length>4_500_000)throw new Error("Image too large after compression (max ~3MB each)");
  }
  const shape=' Return ONLY JSON: {"components":[{"name":"","model":"","category":"microcontroller|sensor|motor|display|led|passive|communication|power|robotics|accessory","quantity":1,"confidence":0.0,"identification_status":"likely_identified|uncertain|unknown","function":"","evidence":"","notes":""}],"uncertain_items":[],"image_summary":"","follow_up_questions":[]}';
  const res=await callAI(env,{prompt:VISION_PROMPT+shape,images:imgs,maxTokens:2000,timeout:60000,vision:true,
    validate:o=>{if(!Array.isArray(o.components))throw new AIError("components missing","bad_output",502);return o}});
  const model=res.model;let out=res.out;
  if(!Array.isArray(out.components))throw new Error("AI output failed validation. Please retry.");
  out.components=out.components.slice(0,60).map(c=>({
    name:str(c.name||"Unknown",120),model:str(c.model,80),
    category:CATS.includes(c.category)?c.category:"accessory",
    quantity:Math.max(1,Math.min(999,parseInt(c.quantity)||1)),
    confidence:Math.max(0,Math.min(1,+c.confidence||0)),
    identification_status:["likely_identified","uncertain","unknown"].includes(c.identification_status)?c.identification_status:"uncertain",
    function:str(c.function,300),evidence:str(c.evidence,300),notes:str(c.notes,300)}));
  out.uncertain_items=strArr(out.uncertain_items);
  out.image_summary=str(out.image_summary,500);
  out.follow_up_questions=strArr(out.follow_up_questions,6);
  return {provider:res.provider,model,attempts:res.attempts,models_tried:res.models_tried,...out};
}
function cleanProject(p){
  return {title:str(p.title||"Untitled invention",140),pitch:str(p.pitch,400),
    what:str(p.what,800),why:str(p.why,600),
    difficulty:["Beginner","Intermediate","Advanced"].includes(p.difficulty)?p.difficulty:"Beginner",
    time:str(p.time,60),required:strArr(p.required,24),owned:strArr(p.owned,24),
    missing:strArr(p.missing,24),compatibility:str(p.compatibility,600),
    alternatives:str(p.alternatives,600),learning:strArr(p.learning),
    feasibility:str(p.feasibility,300),next_steps:strArr(p.next_steps,14),
    wiring:(Array.isArray(p.wiring)?p.wiring:[]).slice(0,24).map(w=>({
      from:str(w.from,120),to:str(w.to,120),note:str(w.note,300)})),
    code:str(p.code,20000),safety:strArr(p.safety)};
}
async function generate(env,body,kind){
  const inv=JSON.stringify((Array.isArray(body.inventory)?body.inventory:[]).slice(0,80));
  const common=`You are an experienced electronics engineer, robotics developer and creative inventor who explains things simply for students and teachers. Inventory JSON: ${inv}. Skill: ${str(body.skill||"Beginner",30)}. Never claim a project is buildable if essential parts are missing — list them under missing. Wiring is proposed and must be reviewed; say so in notes. Arduino code is unverified until tested on hardware; include pin definitions and comments. Low-voltage DC only, never mains.`;
  const prompt=kind==="idea"
    ?`${common} User idea: "${str(body.idea,500)}". Design ONE practical build that uses owned parts where possible: concept, working principle, architecture, components owned/missing, wiring, Arduino code, assembly/testing steps, safety and improvements.`
    :`${common} Mode: ${str(body.mode||"own",20)} (own=only owned parts, few=allow a few missing, dream=big new inventions). Duration: ${str(body.duration||"any",40)}. Generate at least 5 diverse, creative, realistic projects across smart home, robotics, IoT, automation, environment, agriculture, security, wearable, assistive tech, education and creative inventions. Prioritise owned components; avoid basic LED-blink projects. Vary difficulty colours: Beginner, Intermediate, Advanced.`;
  const shape=' Return ONLY JSON: {"projects":[{"title":"","pitch":"","what":"","why":"","difficulty":"Beginner|Intermediate|Advanced","time":"","required":[],"owned":[],"missing":[],"compatibility":"","alternatives":"","learning":[],"feasibility":"","next_steps":[],"wiring":[{"from":"","to":"","note":""}],"code":"Arduino sketch string","safety":[]}]}';
  const res=await callAI(env,{prompt:prompt+shape,maxTokens:6000,timeout:75000,vision:false,
    validate:o=>{if(!Array.isArray(o.projects)||!o.projects.length)throw new AIError("no projects","bad_output",502);return o}});
  return {provider:res.provider,model:res.model,attempts:res.attempts,models_tried:res.models_tried,
    projects:res.out.projects.slice(0,8).map(cleanProject)};
}
export default{async fetch(req,env){
  const url=new URL(req.url);
  if(url.pathname.startsWith("/api/")){
    if(req.method!=="POST"&&url.pathname!=="/api/health")return json({error:"POST only"},405);
    const origin=req.headers.get("origin");
    if(origin){try{if(new URL(origin).host!==url.host)return json({error:"Cross-origin API calls are not allowed"},403)}catch{return json({error:"Bad origin"},403)}}
    if(url.pathname==="/api/health")return json({ok:true,
      provider:env.GEMINI_API_KEY?"gemini":"openrouter",
      providers:{gemini:!!env.GEMINI_API_KEY,openrouter:!!env.OPENROUTER_API_KEY},
      ai_configured:!!(env.GEMINI_API_KEY||env.OPENROUTER_API_KEY),
      model:env.GEMINI_API_KEY?(env.GEMINI_MODEL||GEMINI_DEFAULT):(env.OPENROUTER_MODEL||DEFAULT_MODEL),
      mode:(env.GEMINI_API_KEY||env.OPENROUTER_API_KEY)?"live":"demo"});
    if(!rate(req.headers.get("cf-connecting-ip")||"local"))
      return json({error:"Too many requests — wait a minute and retry.",retry:true},429);
    if(!env.GEMINI_API_KEY&&!env.OPENROUTER_API_KEY)
      return json({error:"Demo mode: no AI key is configured on the server. Add GEMINI_API_KEY (primary) or OPENROUTER_API_KEY (fallback) as a Cloudflare Worker secret to enable real AI.",demo:true},503);
    let body;try{body=await req.json()}catch{return json({error:"Invalid JSON body"},400)}
    try{
      if(url.pathname==="/api/analyze")return json(await analyze(env,body));
      if(url.pathname==="/api/projects")return json(await generate(env,body,"projects"));
      if(url.pathname==="/api/idea")return json(await generate(env,body,"idea"));
      return json({error:"Unknown endpoint"},404);
    }catch(e){
      if(e instanceof AIError)return json({error:e.message,code:e.code,retry:e.code==="ai_busy",
        retry_after_seconds:e.retryAfter||undefined},e.status===503?503:e.status===401?502:502);
      return json({error:"Something went wrong. Please try again shortly.",retry:true},502)}
  }
  return env.ASSETS.fetch(req);
}};
