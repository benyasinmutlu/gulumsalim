// Structural checksum only. This does not verify a person's identity.
export function validTurkishId(value: string) {
  if (!/^[1-9][0-9]{10}$/.test(value)) return false;
  const digits = Array.from(value, Number);
  const odd = digits.slice(0,9).reduce((n,d,i)=>n+(i%2===0?d:0),0);
  const even = digits.slice(0,9).reduce((n,d,i)=>n+(i%2===1?d:0),0);
  return (odd*7 + even*9)%10 === digits[9] && (odd+even+digits[9]!)%10 === digits[10];
}
export const identityError = "Geçerli, 11 haneli bir T.C. kimlik numarası girin.";
