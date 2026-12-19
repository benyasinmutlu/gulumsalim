"use client";

import AddressSuggestions from "../../odeme/address-suggestions";
import { AddressParts } from "../../odeme/address-parts";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { ClientApiError, mutateJson } from "@/lib/client-api";
import type { CustomerAddress } from "@/lib/types";

interface Props {
  address?: CustomerAddress;
  onDone: () => void;
}

export default function AddressForm({ address, onDone }: Props) {
  const router = useRouter();
  const [fullName, setFullName] = useState(address?.fullName ?? "");
  const [phone, setPhone] = useState(address?.phone ?? "");
  const [city, setCity] = useState(address?.city ?? "");
  const [district, setDistrict] = useState(address?.district ?? "");
  const [title,setTitle]=useState(address?.title??"");
  const [parts,setParts]=useState({neighborhood:"",street:"",building:"",floor:"",unit:"",note:""});
  const [line, setAddressLine] = useState(address?.addressLine ?? "");
  const addressLine = [parts.neighborhood, parts.street, parts.building && "No "+parts.building, parts.floor && "Kat "+parts.floor, parts.unit && "Daire "+parts.unit,line,parts.note].filter(Boolean).join(", ");
  const [zipCode, setZipCode] = useState(address?.zipCode ?? "");
  const [isDefault, setIsDefault] = useState(address?.isDefault ?? false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setLoading(true);
    setError(null);
    const body = { title, fullName, phone, city, district, addressLine, zipCode: zipCode || undefined, isDefault };
    try {
      if (address) {
        await mutateJson(`/addresses/${address.id}`, "PATCH", body);
      } else {
        await mutateJson("/addresses", "POST", body);
      }
      router.refresh();
      onDone();
    } catch (err) {
      setError(err instanceof ClientApiError ? err.message : "Adres kaydedilemedi");
    } finally {
      setLoading(false);
    }
  }

  return (
    <form className="form-card address-form" onSubmit={handleSubmit}>
      <div className="form-group">
        <AddressSuggestions city={city} district={district} neighborhood={parts.neighborhood}/>
        <label>Adres başlığı<input className="form-control" value={title} maxLength={42} onChange={e=>setTitle(e.target.value)}/></label>
        <label>Ad Soyad</label>
        <input className="form-control" value={fullName} onChange={(e) => setFullName(e.target.value)} required />
      </div>
      <div className="form-group">
        <label>Telefon</label>
        <input className="form-control" value={phone} onChange={(e) => setPhone(e.target.value)} required />
      </div>
      <div className="form-group">
        <label>İl</label>
        <input className="form-control" list="area-0" value={city} onChange={(e) => {setCity(e.target.value);setDistrict("");setParts({...parts,neighborhood:"",street:""})}} required />
      </div>
      <div className="form-group">
        <label>İlçe</label>
        <input className="form-control" list="area-1" value={district} onChange={(e) => {setDistrict(e.target.value);setParts({...parts,neighborhood:"",street:""})}} required />
      </div>
      <div className="form-group">
        <AddressParts parts={parts} setParts={setParts}/>
        <label htmlFor="full-address">Açık adres</label>
        {addressLine.length>300&&<span role="alert">Adres en fazla 300 karakter olabilir.</span>}
        <textarea
          className="form-control"
          rows={3}
          id="full-address" value={line}
          onChange={(e) => setAddressLine(e.target.value)}
          required={addressLine.length<5}
        />
      </div>
      <div className="form-group">
        <label>Posta Kodu</label>
        <input className="form-control" value={zipCode} onChange={(e) => setZipCode(e.target.value)} />
      </div>
      <div className="form-group">
        <label>
          <input type="checkbox" checked={isDefault} onChange={(e) => setIsDefault(e.target.checked)} /> Varsayılan
          adresim
        </label>
      </div>
      {error && <p className="error-text">{error}</p>}
      <div className="address-form-actions">
        <button className="btn btn-sm" type="submit" disabled={loading||addressLine.length>300}>
          {loading ? "Kaydediliyor..." : "Kaydet"}
        </button>
        <button className="btn btn-secondary btn-sm" type="button" onClick={onDone}>
          Vazgeç
        </button>
      </div>
    </form>
  );
}
