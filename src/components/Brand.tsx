export function Logo({ light = false, small = false }: { light?: boolean; small?: boolean }) {
  return (
    <span className="inline-flex items-center gap-2">
      <img src="/icon.svg" alt="" className={small ? 'h-7 w-7' : 'h-9 w-9'} />
      <span className={`font-bold tracking-tight ${small ? 'text-base' : 'text-lg'} ${light ? 'text-white' : 'text-brand-800'}`}>
        Isi<span className={light ? 'text-emerald-300' : 'text-brand-600'}>Fleets</span>
      </span>
    </span>
  );
}
