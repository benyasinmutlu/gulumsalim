// Send only numeric public administrative IDs upstream, never an address.
export async function GET(request: Request) {
  const query = new URL(request.url).searchParams;
  const province = query.get("province");
  const district = query.get("district");
  if ([province,district].some(id => id !== null && !/^\d{1,5}$/.test(id))) return new Response(null,{status:400});
  const path = district ? "neighborhoods?fields=id,name&districtId="+district :
    province ? "districts?fields=id,name&provinceId="+province : "provinces?fields=id,name";
  try {
    const r = await fetch("https://api.turkiyeapi.dev/v1/"+path, { next:{revalidate:86400},signal:AbortSignal.timeout(3500) });
    if (!r.ok) throw Error();
    const {data} = await r.json();
    if (!Array.isArray(data)) throw Error();
    return Response.json(data.filter(x=>typeof x?.name==="string").map(({name,id})=>({name,id})),{headers:{"Cache-Control":"public, max-age=3600"}});
  } catch { return Response.json([], {status:503}); }
}
