import { describe, expect, it } from "vitest";
import { classifyTripCalendarEvent, tripCalendarDisplayEvents } from "../lib/tripCalendarDisplay";
import { tripAvailability } from "../lib/tripPlanner";

const trip = {
  destinationCity: "San José",
  travelStartsAt: new Date("2026-10-01T14:00:00Z"),
  travelEndsAt: new Date("2026-10-01T22:00:00Z"),
};
const event = {
  gcalCalendarId: "primary", summary: "Planning session", description: null,
  location: null, crmMeetingEligible: false,
};

describe("trip calendar display classification", () => {
  it.each([
    ["Flight UA 100", null],
    ["Hotel reservation", null],
    ["Amtrak train ticket", null],
    ["Train to Boston", "Reservation confirmed"],
    ["Car rental", "Pickup confirmation ABC123"],
    ["Rental car reservation", null],
  ])("shows plausible travel booking %s", (summary, description) => {
    expect(classifyTripCalendarEvent(trip, { ...event, summary, description })).toBe("relevant");
  });
  it.each([
    ["Art event", "123 Main St., SAN JOSE, CA", "relevant"],
    ["Different city", "San Josef, CA", "other"],
    ["Remote meeting", "https://zoom.us/j/123", "other"],
    ["Destination only in title: San José", null, "other"],
    ["Train planning working group", null, "other"],
    ["Car rental policy discussion", null, "other"],
  ])("uses normalized location and conservative booking evidence for %s", (summary, location, expected) => {
    expect(classifyTripCalendarEvent(trip, { ...event, summary, location })).toBe(expected);
  });
  it("uses shared CRM eligibility, never legacy matches or unlinked invitees", () => {
    expect(classifyTripCalendarEvent({}, { ...event, crmMeetingEligible: true })).toBe("relevant");
    const unlinked = { ...event, matchedPersonIds: ["stale-person"], attendeeEmails: ["unknown@example.test"] };
    expect(classifyTripCalendarEvent({}, unlinked)).toBe("other");
    expect(classifyTripCalendarEvent({}, { ...event, location: "San José" })).toBe("other");
  });
  it("keeps birthdays revealable even with destination or CRM evidence", () => {
    expect(classifyTripCalendarEvent(trip, { ...event, summary: "Alex's birthday", crmMeetingEligible: true })).toBe("birthday");
    expect(classifyTripCalendarEvent(trip, { ...event, gcalCalendarId: "addressbook#contacts@group.v.calendar.google.com" })).toBe("birthday");
  });
  it("excludes positive voice-message phishing before relevance, but not legitimate discussions", () => {
    const spam = { ...event, summary: "You have a new voice message", description: "Listen to your message: https://attacker.example.test", crmMeetingEligible: true, location: "San José" };
    expect(classifyTripCalendarEvent(trip, spam)).toBe("spam");
    expect(tripCalendarDisplayEvents(trip, [spam])).toEqual([]);
    expect(classifyTripCalendarEvent(trip, { ...event, summary: "Voice message notification", description: "Play voicemail https://attacker.example.test" })).toBe("spam");
    expect(classifyTripCalendarEvent(trip, { ...event, summary: "Discuss voice message security", description: "View https://example.test/agenda", crmMeetingEligible: true })).toBe("relevant");
    expect(classifyTripCalendarEvent(trip, { ...event, summary: "New voice message", crmMeetingEligible: true })).toBe("relevant");
  });
  it("does not mutate source events or subtract a different set from availability", () => {
    const events = [
      { ...event, startAt: new Date("2026-10-01T15:00:00Z"), endAt: new Date("2026-10-01T16:00:00Z"), status: "confirmed" },
      { ...event, summary: "Voice message", description: "Listen https://attacker.example.test", startAt: new Date("2026-10-01T17:00:00Z"), endAt: new Date("2026-10-01T18:00:00Z"), status: "confirmed" },
    ];
    const before = tripAvailability(trip, events);
    const snapshot = structuredClone(events);
    expect(tripCalendarDisplayEvents(trip, events)).toHaveLength(1);
    expect(events).toEqual(snapshot);
    expect(tripAvailability(trip, events)).toEqual(before);
    expect(before).toMatchObject({ scheduledMinutes: 120, availableMinutes: 360 });
  });
});
