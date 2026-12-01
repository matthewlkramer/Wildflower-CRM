import { describe, expect, it } from "vitest";
import type {
  TripPlanDetail,
  TripPlanSummary,
} from "@workspace/api-client-react";
import {
  buildTripData,
  filterTripsByTraveler,
  getTripCalendarDisplay,
  groupTripTravelBookings,
  showRawOutreachDates,
  tripCalendarEventKey,
  tripPeriod,
  type TripFormState,
} from "./trip-planner";

it("keeps ongoing trips upcoming and completed trips available under Past", () => {
  const now = Date.parse("2026-11-11T18:00:00.000Z");
  expect(tripPeriod({ archivedAt: null, travelEndsAt: "2026-11-12T01:00:00.000Z" }, now)).toBe("upcoming");
  expect(tripPeriod({ archivedAt: null, travelEndsAt: "2026-11-10T01:00:00.000Z" }, now)).toBe("past");
  expect(tripPeriod({ archivedAt: "2026-11-09T01:00:00.000Z", travelEndsAt: "2026-11-10T01:00:00.000Z" }, now)).toBe("archived");
});

describe("trip planner form", () => {
  it("stores one availability window and clears legacy timing fields", () => {
    const form: TripFormState = {
      travelerUserId: "user_1",
      title: "  Philadelphia visit  ",
      destinationCity: " Philadelphia ",
      destinationState: " PA ",
      timeZone: "America/New_York",
      availableStartsAt: "2026-10-01T13:00:00.000Z",
      availableEndsAt: "2026-10-01T20:00:00.000Z",
      notes: "  Priority meetings  ",
    };

    expect(buildTripData(form)).toEqual({
      travelerUserId: "user_1",
      title: "Philadelphia visit",
      destinationCity: "Philadelphia",
      destinationState: "PA",
      timeZone: "America/New_York",
      travelStartsAt: "2026-10-01T13:00:00.000Z",
      travelEndsAt: "2026-10-01T20:00:00.000Z",
      meetingWindowStartsAt: null,
      meetingWindowEndsAt: null,
      outboundTravelMinutes: null,
      returnTravelMinutes: null,
      notes: "Priority meetings",
    });
  });
});

describe("trip planner calendar display", () => {
  const event = (
    id: string,
    summary: string,
    overrides: Partial<{
      status: string | null;
      description: string | null;
      gcalCalendarId: string;
      gcalEventId: string;
      tripDisplay: "relevant" | "other" | "birthday";
    }> = {},
  ) => ({
    id,
    summary,
    status: "confirmed",
    description: null,
    gcalCalendarId: "primary",
    gcalEventId: id,
    tripDisplay: "relevant" as "relevant" | "other" | "birthday",
    ...overrides,
  });

  it("hides birthdays and manually hidden events but can reveal them", () => {
    const events = [
      event("visible", "Donor meeting"),
      event("manual", "Internal hold"),
      event("birthday", "Alex's birthday", { tripDisplay: "birthday" }),
      event("unrelated", "Unrelated event", { tripDisplay: "other" }),
      event("cancelled", "Cancelled meeting", { status: "cancelled" }),
    ];

    const hidden = getTripCalendarDisplay(
      events,
      [tripCalendarEventKey(events[1])],
      false,
    );
    expect(hidden.hiddenCount).toBe(3);
    expect(hidden.events.map(({ event: item }) => item.id)).toEqual([
      "visible",
    ]);

    const revealed = getTripCalendarDisplay(
      events,
      [tripCalendarEventKey(events[1])],
      true,
    );
    expect(revealed.events.map(({ event: item }) => item.id)).toEqual([
      "visible",
      "manual",
      "birthday",
      "unrelated",
    ]);
  });

  it("keeps a hidden event hidden if the database row ID changes on refresh", () => {
    const original = event("row-1", "Internal hold", {
      gcalEventId: "google-event-1",
    });
    const refreshed = event("row-2", "Internal hold", {
      gcalEventId: "google-event-1",
    });
    expect(
      getTripCalendarDisplay(
        [refreshed],
        [tripCalendarEventKey(original)],
        false,
      ).events,
    ).toEqual([]);
  });

  it("restores automatic hides across reloads, with manual hiding taking priority", () => {
    const original = event("row-1", "Other meeting", { tripDisplay: "other", gcalEventId: "provider-1" });
    const refreshed = { ...original, id: "row-2" };
    const persisted = JSON.parse(JSON.stringify([tripCalendarEventKey(original)]));
    expect(getTripCalendarDisplay([refreshed], [], false, persisted).events).toHaveLength(1);
    expect(getTripCalendarDisplay([refreshed], persisted, false, persisted).events).toEqual([]);
    // A relevant event does not override a manual Hide choice.
    expect(getTripCalendarDisplay([{ ...refreshed, tripDisplay: "relevant" }], persisted, false).events).toEqual([]);
    expect(getTripCalendarDisplay([refreshed], persisted, true).events[0].manuallyHidden).toBe(true);
  });

  it("can restore birthdays and separates equal provider event IDs on different calendars", () => {
    const birthday = event("birthday", "Birthday", { tripDisplay: "birthday" });
    const otherCalendar = { ...birthday, gcalCalendarId: "secondary" };
    expect(getTripCalendarDisplay([birthday, otherCalendar], [], false, [tripCalendarEventKey(birthday)]).events.map(({ event }) => event.id)).toEqual(["birthday"]);
  });
});

describe("trip planner list", () => {
  it("filters trips to one traveler while preserving the all view", () => {
    const trips = [
      { id: "trip_1", travelerUserId: "user_1" },
      { id: "trip_2", travelerUserId: "user_2" },
      { id: "trip_3", travelerUserId: "user_1" },
    ] as TripPlanSummary[];

    expect(filterTripsByTraveler(trips, "all").map((trip) => trip.id)).toEqual([
      "trip_1",
      "trip_2",
      "trip_3",
    ]);
    expect(
      filterTripsByTraveler(trips, "user_1").map((trip) => trip.id),
    ).toEqual(["trip_1", "trip_3"]);
  });
});

describe("trip travel booking summary", () => {
  it("separates flight and hotel evidence for the summary states", () => {
    const bookings = [
      {
        kind: "flight",
        source: "calendar",
        sourceId: "flight_1",
        title: "UA 1452 to New York",
      },
      {
        kind: "hotel",
        source: "gmail",
        sourceId: "hotel_1",
        title: "New York Marriott Marquis",
      },
    ] as TripPlanDetail["travelBookings"];

    expect(groupTripTravelBookings(bookings)).toEqual({
      flights: [bookings[0]],
      hotels: [bookings[1]],
    });
    expect(groupTripTravelBookings([])).toEqual({ flights: [], hotels: [] });
  });
});

describe("trip outreach evidence", () => {
  it("does not mix stale keyword-match dates into a current reviewed status", () => {
    expect(showRawOutreachDates({ evidenceStatus: "responded" })).toBe(false);
    expect(showRawOutreachDates({ evidenceStatus: "not_invited" })).toBe(false);
    expect(showRawOutreachDates({ evidenceStatus: null })).toBe(true);
  });
});
