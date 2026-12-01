import { detectTripTravelKind } from "./tripTravelBookings";

type DisplayEvent = {
  summary?: string | null;
  description?: string | null;
  location?: string | null;
  gcalCalendarId: string;
  crmMeetingEligible?: boolean;
};

/** Positive, narrowly shaped notification phishing only, not a title blacklist
 * for meetings about voicemail/security. Never used for free/busy or sync. */
export function isTripCalendarSpam(event: DisplayEvent): boolean {
  const title = (event.summary ?? "").slice(0, 1_000).trim();
  const text = `${title}\n${(event.description ?? "").slice(0, 30_000)}`;
  return (
    /^(?:(?:you have|you received|new|missed|unread|notification|received)\b.{0,80})?(?:voice[ -]?mail|voice[ -]?message|audio message)\b/i.test(title) &&
    /\b(?:listen|play|retrieve|access|view|download)\b/i.test(text) &&
    /(?:https?:\/\/|href\s*=|\.html?\b)/i.test(text)
  );
}

function normalizeLocation(value?: string | null): string {
  return (value ?? "").slice(0, 4_000).normalize("NFKD")
    .replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

/** Call only with already-authorized events. No source mutations or date math. */
export function classifyTripCalendarEvent(
  trip: { destinationCity?: string | null },
  event: DisplayEvent,
): "relevant" | "other" | "birthday" | "spam" {
  if (isTripCalendarSpam(event)) return "spam";
  if (
    event.gcalCalendarId.toLowerCase().includes("#contacts@group.v.calendar.google.com") ||
    /\bbirthdays?\b/i.test(`${event.summary ?? ""} ${(event.description ?? "").slice(0, 30_000)}`)
  ) return "birthday";
  // Reuse flight/hotel evidence without broadening the booking-summary authority.
  if (detectTripTravelKind({
    title: event.summary, description: event.description, location: event.location,
  })) return "relevant";
  const title = (event.summary ?? "").slice(0, 1_000);
  const text = `${title}\n${(event.description ?? "").slice(0, 30_000)}`;
  if (
    (/\b(?:train|rail|amtrak|eurostar)\b/i.test(title) ||
      /\b(?:car rental|rental car|rent[ -]a[ -]car)\b/i.test(title)) &&
    /\b(?:booking|reservation|confirmation|confirmed|ticket|pickup|pick-up|drop-off|itinerary|departure|departs|arrival|arrives)\b/i.test(text)
  ) return "relevant";
  const city = normalizeLocation(trip.destinationCity);
  const location = normalizeLocation(event.location);
  if (city && ` ${location} `.includes(` ${city} `)) return "relevant";
  if (event.crmMeetingEligible === true) return "relevant";
  return "other";
}

/** Spam never reaches either display mode; all other decisions are reversible. */
export function tripCalendarDisplayEvents<T extends DisplayEvent>(
  trip: { destinationCity?: string | null },
  authorizedEvents: readonly T[],
) {
  return authorizedEvents.flatMap((event) => {
    const tripDisplay = classifyTripCalendarEvent(trip, event);
    return tripDisplay === "spam" ? [] : [{ ...event, tripDisplay }];
  });
}
