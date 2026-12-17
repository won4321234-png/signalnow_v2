type Request = { method?: string; query: Record<string, unknown>; headers?: Record<string, string | string[] | undefined> };
type Response = { status: (code: number) => Response; setHeader: (name: string, value: string) => Response; json: (body: unknown) => void };
type RiskArea = { lat: number; lng: number; name: string; causes: string[]; accidentCount: number };
const API_URL = "https://apis.data.go.kr/B552061/accidentRiskArea/getRestAccidentRiskArea";
const CACHE_TTL_MS = 24 * 60 * 60 * 1000, REQUEST_TIMEOUT_MS = 12_000, RATE_WINDOW_MS = 60_000, RATE_MAX = 12;
const cache = new Map<string, { expiresAt: number; areas: RiskArea[]; year: string }>();
const rateBuckets = new Map<string, { startedAt: number; count: number }>();
const DISTRICTS: Record<string, string[]> = {
  "31": ["140", "110", "170", "200", "710"],
  "11": ["110", "140", "170", "200", "215", "230", "260", "290", "305", "320", "350", "380", "410", "440", "470", "500", "530", "545", "560", "590", "620", "650", "680", "710", "740"],
};
function json(res: Response, status: number, body: unknown) { res.status(status).setHeader("Cache-Control", "no-store, max-age=0").json(body); }
function clientIp(req: Request): string {
  const raw = req.headers?.["x-vercel-forwarded-for"] ?? req.headers?.["x-forwarded-for"], value = Array.isArray(raw) ? raw[0] : raw;
  return String(value ?? "unknown").split(",")[0].trim() || "unknown";
}
function allow(req: Request): boolean {
  const now = Date.now(), key = clientIp(req);
  if (rateBuckets.size > 5000) for (const [id, bucket] of rateBuckets) if (now - bucket.startedAt > RATE_WINDOW_MS) rateBuckets.delete(id);
  const current = rateBuckets.get(key);
  if (!current || now - current.startedAt >= RATE_WINDOW_MS) { rateBuckets.set(key, { startedAt: now, count: 1 }); return true; }
  if (current.count >= RATE_MAX) return false;
  current.count += 1; return true;
}
// EPSG:5179 (Korea 2000 / Unified CS) inverse Transverse Mercator using GRS80.
function utmkToWgs84(x: number, y: number): { lat: number; lng: number } | null {
  if (!Number.isFinite(x) || !Number.isFinite(y) || x < 500000 || x > 1600000 || y < 1400000 || y > 2400000) return null;
  const a = 6378137, f = 1 / 298.257222101, e2 = f * (2 - f), ep2 = e2 / (1 - e2), k0 = 0.9996;
  const lon0 = 127.5 * Math.PI / 180, lat0 = 38 * Math.PI / 180, e4 = e2 * e2, e6 = e4 * e2;
  const meridian = (phi: number) => a * ((1-e2/4-3*e4/64-5*e6/256)*phi - (3*e2/8+3*e4/32+45*e6/1024)*Math.sin(2*phi) + (15*e4/256+45*e6/1024)*Math.sin(4*phi) - (35*e6/3072)*Math.sin(6*phi));
  const xx = (x - 1000000) / k0, yy = (y - 2000000) / k0, mu = (meridian(lat0) + yy) / (a * (1-e2/4-3*e4/64-5*e6/256));
  const root = Math.sqrt(1-e2), e1 = (1-root)/(1+root), e1_2=e1*e1, e1_3=e1_2*e1, e1_4=e1_3*e1;
  const phi1 = mu + (3*e1/2-27*e1_3/32)*Math.sin(2*mu) + (21*e1_2/16-55*e1_4/32)*Math.sin(4*mu) + (151*e1_3/96)*Math.sin(6*mu) + (1097*e1_4/512)*Math.sin(8*mu);
  const sin=Math.sin(phi1), cos=Math.cos(phi1), tan=Math.tan(phi1), n1=a/Math.sqrt(1-e2*sin*sin), t1=tan*tan, c1=ep2*cos*cos, r1=a*(1-e2)/Math.pow(1-e2*sin*sin,1.5), d=xx/n1;
  const lat=phi1-(n1*tan/r1)*(d*d/2-(5+3*t1+10*c1-4*c1*c1-9*ep2)*Math.pow(d,4)/24+(61+90*t1+298*c1+45*t1*t1-252*ep2-3*c1*c1)*Math.pow(d,6)/720);
  const lng=lon0+(d-(1+2*t1+c1)*Math.pow(d,3)/6+(5-2*c1+28*t1-3*c1*c1+8*ep2+24*t1*t1)*Math.pow(d,5)/120)/cos;
  const result={lat:lat*180/Math.PI,lng:lng*180/Math.PI};
  return result.lat>=32&&result.lat<=40&&result.lng>=124&&result.lng<=132?result:null;
}
function records(payload: unknown): Record<string, unknown>[] {
  if (!payload || typeof payload !== "object") return [];
  const root=payload as Record<string, unknown>, response=(root.response&&typeof root.response==="object"?root.response:root) as Record<string, unknown>;
  const body=(response.body&&typeof response.body==="object"?response.body:response) as Record<string, unknown>, items=(body.items&&typeof body.items==="object"?body.items:body) as Record<string, unknown>, item=items.item;
  return Array.isArray(item)?item.filter((v):v is Record<string,unknown>=>Boolean(v&&typeof v==="object")):item&&typeof item==="object"?[item as Record<string,unknown>]:[];
}
function clean(payload: unknown): RiskArea[] {
  return records(payload).flatMap((item) => {
    const point=utmkToWgs84(Number(item.cntpnt_utmk_x_crd),Number(item.cntpnt_utmk_y_crd)); if (!point) return [];
    const raw=item.cause_anals_ty_nm ?? item.str_cause_anals_ty_nm ?? [], causes=Array.isArray(raw)?raw.map(String):typeof raw==="string"?raw.split(/[;,]/).map((v)=>v.trim()).filter(Boolean):[];
    const count=Number(item.tot_acc_cnt);
    return [{...point,name:String(item.acc_risk_area_nm??"사고위험지역"),causes,accidentCount:Number.isFinite(count)?Math.max(0,count):0}];
  });
}
async function fetchDistrict(serviceKey: string, year: number, siDo: string, guGun: string): Promise<RiskArea[]> {
  const url=new URL(API_URL);
  url.searchParams.set("ServiceKey",serviceKey); url.searchParams.set("searchYearCd",String(year)); url.searchParams.set("siDo",siDo);
  url.searchParams.set("guGun",guGun); url.searchParams.set("type","json"); url.searchParams.set("numOfRows","100"); url.searchParams.set("pageNo","1");
  const controller=new AbortController(), timer=setTimeout(()=>controller.abort(),REQUEST_TIMEOUT_MS);
  try {
    const response=await fetch(url,{headers:{Accept:"application/json"},signal:controller.signal});
    if(!response.ok) throw new Error("upstream status "+response.status);
    const body=await response.json() as unknown, root=body as Record<string,unknown>, responseNode=root?.response as Record<string,unknown>|undefined, header=responseNode?.header as Record<string,unknown>|undefined;
    const resultCode=String(header?.resultCode??root?.resultCode??"00");
    if(resultCode!=="00"&&resultCode!=="03") throw new Error("provider code "+resultCode);
    return clean(body);
  } finally { clearTimeout(timer); }
}
export default async function handler(req: Request,res: Response) {
  const origin=req.headers?.origin, host=req.headers?.["x-forwarded-host"]??req.headers?.host, requestOrigin=Array.isArray(origin)?origin[0]:origin, requestHost=Array.isArray(host)?host[0]:host;
  if(requestOrigin&&(!requestHost||(()=>{try{return new URL(requestOrigin).host.toLowerCase()!==requestHost.toLowerCase();}catch{return true;}})())) return json(res,403,{error:"Cross-origin request denied"});
  if(req.method&&req.method!=="GET"){res.setHeader("Allow","GET");return json(res,405,{error:"Method not allowed"});}
  if(!allow(req)) return json(res,429,{error:"Accident risk rate limit exceeded"});
  const siDo=String(req.query.siDo??"").trim();
  if(!Object.prototype.hasOwnProperty.call(DISTRICTS,siDo)) return json(res,400,{error:"Unsupported siDo"});
  const serviceKey=process.env.TRAFFIC_API_SERVICE_KEY?.trim();
  if(!serviceKey) return json(res,503,{error:"Accident risk service key is not configured"});
  const now=Date.now(), cached=cache.get(siDo);
  if(cached&&cached.expiresAt>now) return res.status(200).setHeader("Cache-Control","public, max-age=3600").json({areas:cached.areas,year:cached.year,cached:true});
  try {
    const results=await Promise.all(DISTRICTS[siDo].map(async (district) => {
      try { const current=await fetchDistrict(serviceKey,2024,siDo,district); if(current.length) return {areas:current,year:"2024"}; const previous=await fetchDistrict(serviceKey,2023,siDo,district); return {areas:previous,year:"2023"}; }
      catch { return {areas:[] as RiskArea[],year:"unavailable"}; }
    }));
    if (results.every((result) => result.year === "unavailable")) return json(res,502,{error:"Accident risk provider unavailable"});
    const areas=[...new Map(results.flatMap((result)=>result.areas).map((area)=>[area.lat.toFixed(6)+":"+area.lng.toFixed(6)+":"+area.name,area])).values()];
    const year=results.some((result)=>result.year==="2024")?"2024":results.some((result)=>result.year==="2023")?"2023":"unavailable";
    cache.set(siDo,{expiresAt:now+CACHE_TTL_MS,areas,year});
    return res.status(200).setHeader("Cache-Control","public, max-age=3600").json({areas,year,cached:false});
  } catch { return json(res,502,{error:"Accident risk provider unavailable"}); }
}