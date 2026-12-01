/** Environment-neutral list labels shared by UI display and server ordering. */
export type RegionLabelRow = {
  id: string; name: string; displayPath: string; type?: string | null;
  parentRegionId?: string | null; stateAbbreviation?: string | null;
};
const states = "Alabama:AL|Alaska:AK|Arizona:AZ|Arkansas:AR|California:CA|Colorado:CO|Connecticut:CT|Delaware:DE|Florida:FL|Georgia:GA|Hawaii:HI|Idaho:ID|Illinois:IL|Indiana:IN|Iowa:IA|Kansas:KS|Kentucky:KY|Louisiana:LA|Maine:ME|Maryland:MD|Massachusetts:MA|Michigan:MI|Minnesota:MN|Mississippi:MS|Missouri:MO|Montana:MT|Nebraska:NE|Nevada:NV|New Hampshire:NH|New Jersey:NJ|New Mexico:NM|New York:NY|North Carolina:NC|North Dakota:ND|Ohio:OH|Oklahoma:OK|Oregon:OR|Pennsylvania:PA|Rhode Island:RI|South Carolina:SC|South Dakota:SD|Tennessee:TN|Texas:TX|Utah:UT|Vermont:VT|Virginia:VA|Washington:WA|West Virginia:WV|Wisconsin:WI|Wyoming:WY|Puerto Rico:PR";
const abbreviations: [RegExp, string][] = [
  [/\bNew York State\b/gi, "NY"], [/\bWashington State\b/gi, "WA"],
  [/\bWashington \(D\.?C\.?\)/gi, "DC"], [/\bWashington, D\.?C\.?/gi, "DC"],
  ...states.split("|").sort((a, b) => b.length - a.length).map((pair): [RegExp, string] => {
    const [name, abbr] = pair.split(":");
    return [new RegExp(`\\b${name}\\b`, "gi"), abbr];
  }),
];
export function abbreviateUsStates(value: string | null | undefined): string {
  return abbreviations.reduce((text, [pattern, abbr]) => text.replace(pattern, abbr), value ?? "");
}
export function regionDisplayName(r: RegionLabelRow, byId?: Map<string, RegionLabelRow>): string {
  const fallback = () => {
    const raw = r.displayPath?.trim() || r.name;
    return abbreviateUsStates(raw === "United States" ? "" : raw.replace(/^United States, /, ""));
  };
  if (!byId) return fallback();
  function ancestor(type: string) {
    let current: RegionLabelRow | undefined = r;
    const seen = new Set<string>();
    while (current && !seen.has(current.id)) {
      if (current.type === type) return current;
      seen.add(current.id);
      current = current.parentRegionId ? byId!.get(current.parentRegionId) : undefined;
    }
    return undefined;
  }
  if (r.type === "state" || r.type === "multi_state_region") return r.name;
  const state = ancestor("state");
  const abbr = state ? state.stateAbbreviation || abbreviateUsStates(state.name) : "";
  if (!abbr) return fallback();
  if (["region_within_state", "metro_area", "city"].includes(r.type ?? "")) return `${r.name}, ${abbr}`;
  if (r.type === "neighborhood") {
    const city = ancestor("city");
    return [r.name, city?.name, abbr].filter(Boolean).join(", ");
  }
  return fallback();
}
export function userDisplayName(u: {
  displayName?: string | null; firstName?: string | null; lastName?: string | null; email: string;
}): string {
  return u.displayName?.trim() || [u.firstName, u.lastName].filter(Boolean).join(" ").trim() || u.email;
}
