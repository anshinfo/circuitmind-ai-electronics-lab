// CircuitMind — Cloudflare Worker: static assets + secure OpenRouter proxy.
// Secret: OPENROUTER_API_KEY (wrangler secret put / dashboard). Never sent to browser, never in code.
// Model: OPENROUTER_MODEL env, default "openrouter/free". Vision: if the free router
// is selected, a free vision-capable model is discovered from the OpenRouter
// catalogue. Never silently switches to a paid model; no paid fallback, ever.
const OR = "https://openrouter.ai/api/v1";
const DEFAULT_MODEL = "openrouter/free";
const hits = new Map();
function rate(ip){const n=Date.now(),a=(hits.get(ip)||[]).filter(t=>n-t<60000);a.push(n);hits.set(ip,a);return a.length<=12}
function json(o,s=200){return new Response(JSON.stringify(o),{status:s,headers:{"content-type":"application/json","cache-control":"no-store"}})}
async function orFetch(env,path,body,timeout=90000){
  const c=new AbortController();const t=setTimeout(()=>c.abort(),timeout);
  try{
    const r=await fetch(OR+path,{method:"POST",signal:c.signal,
      headers:{Authorization:`Bearer ${env.OPENROUTER_API_KEY}`,"content-type":"application/json","HTTP-Referer":"https://circuitmind.anshpatel4090.workers.dev","X-Title":"CircuitMind"},
      body:JSON.stringify(body)});
    const txt=await r.text();let data;try{data=JSON.parse(txt)}catch{data={}}
    if(!r.ok)throw new Error(`OpenRouter ${r.status}: ${data?.error?.message||"request failed"} (free model availability can vary — please retry)`);
    return data;
  }catch(e){
    if(e.name==="AbortError")throw new Error("OpenRouter request timed out — free models can be slow. Please retry.");
    throw e;
  }finally{clearTimeout(t)}
}
function extractText(d){
  if(typeof d.output_text==="string"&&d.output_text)return d.output_text;
  if(Array.isArray(d.output))for(const o of d.output){
    if(o.type==="refusal")throw new Error("The AI declined this request. Try a clearer photo.");
    for(const c of (o.content||[])){
      if(c.type==="refusal")throw new Error("The AI declined this request. Try a clearer photo.");
      if(typeof c.text==="string"&&c.text)return c.text;
    }
  }
  const chat=d.choices?.[0]?.message?.content;
  if(typeof chat==="string"&&chat)return chat;
  throw new Error("OpenRouter returned no usable output. Please retry.");
}
function parseJSON(t){
  const s=String(t).replace(/```json|```/g,"").trim();
  const i=s.indexOf("{"),j=s.lastIndexOf("}");
  if(i<0||j<0)throw new Error("AI returned invalid JSON. Please retry.");
  return JSON.parse(s.slice(i,j+1));
}
const str=(v,n)=>String(v??"").slice(0,n);
const strArr=(v,n=12)=>Array.isArray(v)?v.slice(0,n).map(x=>str(x,300)):[];
const CATS=["microcontroller","sensor","motor","display","led","passive","communication","power","robotics","accessory"];

const VISION_PROMPT=`You are an expert electronics component identification assistant for students and makers.
Examine the uploaded photograph(s) carefully. Identify visible electronic components, development boards, modules, sensors, actuators, connectors and accessories.
For every component return name, likely model/part, category, estimated quantity, confidence 0-1, visual evidence, main function in simple friendly words, and notes (important specs only if confidently identifiable).
Distinguish confirmed from uncertain. Do not invent models, specs or quantities. If unreliable, mark unknown/uncertain and ask a follow-up question. Do not assume similar modules are interchangeable.`;

let visionCache={id:null,at:0};
async function visionModel(env){
  const want=env.OPENROUTER_MODEL||DEFAULT_MODEL;
  if(want!==DEFAULT_MODEL)return want;
  if(visionCache.id&&Date.now()-visionCache.at<600000)return visionCache.id;
  // Discover a free vision-capable model from the catalogue; never pick paid.
  try{
    const r=await fetch(OR+"/models");const d=await r.json();
    const zero=v=>v==="0"||v===0||v==="0.0";
    const free=(d.data||[]).filter(m=>{
      const p=m.pricing||{};
      const mods=m.architecture?.input_modalities||m.architecture?.modality||"";
      return (String(m.id).endsWith(":free")||(zero(p.prompt)&&zero(p.completion)))
        && JSON.stringify(mods).includes("image")});
    if(free.length){visionCache={id:free[0].id,at:Date.now()};return free[0].id}
  }catch{}
  return DEFAULT_MODEL; // router may still route to vision; error surfaced honestly if not
}
async function analyze(env,body){
  const imgs=body.images||[];
  if(!Array.isArray(imgs)||!imgs.length||imgs.length>4)throw new Error("Send 1-4 images");
  for(const im of imgs){
    if(typeof im!=="string"||!/^data:image\/(jpeg|png|webp);base64,/.test(im))throw new Error("Only JPG/PNG/WEBP data URLs");
    if(im.length>4_500_000)throw new Error("Image too large after compression (max ~3MB each)");
  }
  const model=await visionModel(env);
  const shape=' Return ONLY JSON: {"components":[{"name":"","model":"","category":"microcontroller|sensor|motor|display|led|passive|communication|power|robotics|accessory","quantity":1,"confidence":0.0,"identification_status":"likely_identified|uncertain|unknown","function":"","evidence":"","notes":""}],"uncertain_items":[],"image_summary":"","follow_up_questions":[]}';
  const content=[{type:"input_text",text:VISION_PROMPT+shape},
    ...imgs.map(u=>({type:"input_image",image_url:u}))];
  let out,last;
  for(let i=0;i<2;i++){
    try{
      const d=await orFetch(env,"/responses",{model,input:[{role:"user",content}]});
      out=parseJSON(extractText(d));break;
    }catch(e){last=e;if(!/invalid JSON|no usable/i.test(e.message))throw e}
  }
  if(!out)throw last;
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
  return {model,...out};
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
  const model=env.OPENROUTER_MODEL||DEFAULT_MODEL;
  const inv=JSON.stringify((Array.isArray(body.inventory)?body.inventory:[]).slice(0,80));
  const common=`You are an experienced electronics engineer, robotics developer and creative inventor who explains things simply for students and teachers. Inventory JSON: ${inv}. Skill: ${str(body.skill||"Beginner",30)}. Never claim a project is buildable if essential parts are missing — list them under missing. Wiring is proposed and must be reviewed; say so in notes. Arduino code is unverified until tested on hardware; include pin definitions and comments. Low-voltage DC only, never mains.`;
  const prompt=kind==="idea"
    ?`${common} User idea: "${str(body.idea,500)}". Design ONE practical build that uses owned parts where possible: concept, working principle, architecture, components owned/missing, wiring, Arduino code, assembly/testing steps, safety and improvements.`
    :`${common} Mode: ${str(body.mode||"own",20)} (own=only owned parts, few=allow a few missing, dream=big new inventions). Duration: ${str(body.duration||"any",40)}. Generate at least 5 diverse, creative, realistic projects across smart home, robotics, IoT, automation, environment, agriculture, security, wearable, assistive tech, education and creative inventions. Prioritise owned components; avoid basic LED-blink projects. Vary difficulty colours: Beginner, Intermediate, Advanced.`;
  let last;
  for(let i=0;i<2;i++){
    try{
      const shape=' Return ONLY JSON: {"projects":[{"title":"","pitch":"","what":"","why":"","difficulty":"Beginner|Intermediate|Advanced","time":"","required":[],"owned":[],"missing":[],"compatibility":"","alternatives":"","learning":[],"feasibility":"","next_steps":[],"wiring":[{"from":"","to":"","note":""}],"code":"Arduino sketch string","safety":[]}]}';
      const d=await orFetch(env,"/responses",{model,
        input:prompt+shape+(i?"\nPrevious output was invalid. Return valid JSON only.":"")});
      const out=parseJSON(extractText(d));
      if(!Array.isArray(out.projects)||!out.projects.length)throw new Error("No projects in AI output. Please retry.");
      return {model,projects:out.projects.slice(0,8).map(cleanProject)};
    }catch(e){last=e;if(!/invalid|No projects/i.test(e.message))throw e}
  }
  throw last;
}
export default{async fetch(req,env){
  const url=new URL(req.url);
  if(url.pathname.startsWith("/api/")){
    if(req.method!=="POST"&&url.pathname!=="/api/health")return json({error:"POST only"},405);
    const origin=req.headers.get("origin");
    if(origin){try{if(new URL(origin).host!==url.host)return json({error:"Cross-origin API calls are not allowed"},403)}catch{return json({error:"Bad origin"},403)}}
    if(url.pathname==="/api/health")return json({ok:true,provider:"openrouter",
      ai_configured:!!env.OPENROUTER_API_KEY,model:env.OPENROUTER_MODEL||DEFAULT_MODEL,
      mode:env.OPENROUTER_API_KEY?"live":"demo"});
    if(!rate(req.headers.get("cf-connecting-ip")||"local"))
      return json({error:"Too many requests — wait a minute and retry.",retry:true},429);
    if(!env.OPENROUTER_API_KEY)
      return json({error:"Demo mode: OPENROUTER_API_KEY is not configured on the server. Add it as a Cloudflare Worker secret to enable real AI.",demo:true},503);
    let body;try{body=await req.json()}catch{return json({error:"Invalid JSON body"},400)}
    try{
      if(url.pathname==="/api/analyze")return json(await analyze(env,body));
      if(url.pathname==="/api/projects")return json(await generate(env,body,"projects"));
      if(url.pathname==="/api/idea")return json(await generate(env,body,"idea"));
      return json({error:"Unknown endpoint"},404);
    }catch(e){return json({error:e.message,retry:true},502)}
  }
  return env.ASSETS.fetch(req);
}};
