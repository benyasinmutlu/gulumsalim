const fields = [
  ["neighborhood","Mahalle"], ["street","Cadde veya sokak"], ["building","Bina no"],
  ["floor","Kat"], ["unit","Daire no"], ["note","Teslimat notu"],
] as const;
type Parts = Record<typeof fields[number][0],string>;
export function AddressParts({parts,setParts}:{parts:Parts;setParts:(value:Parts)=>void}) {
  return <>
    <small>Listede bulamazsanız mahalle ve sokak adını kendiniz yazabilirsiniz.</small>
    {fields.map(([key,label],i)=><label key={key}>{label}
      <input className="form-control" list={i<2?"area-"+(i+2):undefined}
        maxLength={i<2||key==="note"?80:12} value={parts[key]}
        onChange={event=>setParts({...parts,...(key==="neighborhood"?{street:""}:{}),[key]:event.target.value})}/>
    </label>)}
  </>;
}
