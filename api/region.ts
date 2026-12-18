type Request = { method?: string; query: Record<string, unknown>; headers?: Record<string, string | string[] | undefined> };
type Response = { status: (code: number) => Response; setHeader: (name: string, value: string) => Response; json: (body: unknown) => void };
type RegionResult = { siDo: string; guGun: string; legalCode: string; districtCode: string; siDoName: string; guGunName: string; fullName: string };
const API_URL = "https://dapi.kakao.com/v2/local/geo/coord2regioncode.json";
const TTL_MS = 30 * 60 * 1000, RATE_WINDOW_MS = 60_000, RATE_MAX = 30;
const PROVINCES: Record<string,string> = { "11":"서울특별시","26":"부산광역시","27":"대구광역시","28":"인천광역시","29":"광주광역시","30":"대전광역시","31":"울산광역시","36":"세종특별자치시","41":"경기도","43":"충청북도","44":"충청남도","46":"전라남도","47":"경상북도","48":"경상남도","50":"제주특별자치도","51":"강원특별자치도","52":"전북특별자치도" };
const cache: Array<{lat:number;lng:number;expiresAt:number;result:RegionResult}> = [];
const buckets = new Map<string,{startedAt:number;count:number}>();
function respond(res:Response,status:number,body:unknown){return res.status(status).setHeader("Cache-Control","no-store, max-age=0").json(body);}
function clientIp(req:Request){const raw=req.headers?.["x-vercel-forwarded-for"]??req.headers?.["x-forwarded-for"];return String(Array.isArray(raw)?raw[0]:raw??"unknown").split(",")[0].trim()||"unknown";}
function allowed(req:Request){const now=Date.now(),ip=clientIp(req);if(buckets.size>4000)for(const [key,b] of buckets)if(now-b.startedAt>RATE_WINDOW_MS)buckets.delete(key);const b=buckets.get(ip);if(!b||now-b.startedAt>=RATE_WINDOW_MS){buckets.set(ip,{startedAt:now,count:1});return true;}if(b.count>=RATE_MAX)return false;b.count++;return true;}
function distance(a:number,b:number,c:number,d:number){const r=Math.PI/180,dl=(c-a)*r,dg=(d-b)*r,x=Math.sin(dl/2)**2+Math.cos(a*r)*Math.cos(c*r)*Math.sin(dg/2)**2;return 6371000*2*Math.atan2(Math.sqrt(x),Math.sqrt(1-x));}
export default async function handler(req:Request,res:Response){
 const now=Date.now();
 for(let i=cache.length-1;i>=0;i--)if(cache[i].expiresAt<=now)cache.splice(i,1);
 const origin=req.headers?.origin,host=req.headers?.["x-forwarded-host"]??req.headers?.host,o=Array.isArray(origin)?origin[0]:origin,h=Array.isArray(host)?host[0]:host;
 if(o&&(!h||(()=>{try{return new URL(o).host.toLowerCase()!==h.toLowerCase();}catch{return true;}})()))return respond(res,403,{error:"Cross-origin request denied"});
 if(req.method&&req.method!=="GET"){res.setHeader("Allow","GET");return respond(res,405,{error:"Method not allowed"});}
 if(!allowed(req))return respond(res,429,{error:"Region lookup rate limit exceeded"});
 const lat=Number(req.query.lat),lng=Number(req.query.lng);
 if(!Number.isFinite(lat)||lat<32||lat>40||!Number.isFinite(lng)||lng<124||lng>132)return respond(res,400,{error:"Valid Korea GPS coordinates are required"});
 const hit=cache.find(v=>v.expiresAt>Date.now()&&distance(lat,lng,v.lat,v.lng)<=500);
 if(hit)return res.status(200).setHeader("Cache-Control","private, max-age=300").json({...hit.result,cached:true});
 const key=process.env.KAKAO_MOBILITY_REST_KEY?.trim();
 if(!key)return respond(res,503,{error:"Kakao reverse geocoding key is not configured"});
 try{
  const url=new URL(API_URL);url.searchParams.set("x",String(lng));url.searchParams.set("y",String(lat));
  const upstream=await fetch(url,{headers:{Authorization:"KakaoAK "+key,Accept:"application/json"},signal:AbortSignal.timeout(7000)});
  if(!upstream.ok)return respond(res,upstream.status>=500?502:upstream.status,{error:"Reverse geocoding provider failed"});
  const payload=await upstream.json() as {documents?:Array<{region_type?:string;code?:string;region_1depth_name?:string;region_2depth_name?:string;region_3depth_name?:string}>};
  const legal=payload.documents?.find(d=>d.region_type==="B"&&/^\d{10}$/.test(d.code??""));
  if(!legal?.code)return respond(res,404,{error:"Legal-dong region not found"});
  const siDo=legal.code.slice(0,2),guGun=legal.code.slice(2,5),siDoName=legal.region_1depth_name||PROVINCES[siDo]||"";
  const guGunName=legal.region_2depth_name||legal.region_3depth_name||"";
  if(!PROVINCES[siDo]||!guGunName)return respond(res,422,{error:"Unsupported Korean administrative region"});
  const result:RegionResult={siDo,guGun,legalCode:legal.code,districtCode:siDo+guGun+"00000",siDoName,guGunName,fullName:[siDoName,guGunName].filter(Boolean).join(" ")};
  cache.push({lat,lng,expiresAt:Date.now()+TTL_MS,result});while(cache.length>500)cache.shift();
  return res.status(200).setHeader("Cache-Control","private, max-age=300").json({...result,cached:false});
 }catch{return respond(res,502,{error:"Reverse geocoding unavailable"});}
}