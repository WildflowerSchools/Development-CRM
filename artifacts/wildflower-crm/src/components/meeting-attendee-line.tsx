import { Fragment, useId, useState } from "react";
import { Link } from "wouter";
import type { CalendarEvent } from "@workspace/api-client-react";

/** Server orders linked CRM people before unmatched external invitees. */
export function MeetingAttendeeLine({ event }: { event: CalendarEvent }) {
  const [expandedMeetingId, setExpandedMeetingId] = useState<string | null>(null);
  const attendeeListId = useId();
  const attendees = event.meetingAttendees ?? [];
  const expanded = expandedMeetingId === event.id;
  const visibleAttendees = expanded ? attendees : attendees.slice(0, 4);
  return (
    <div className="mt-1 text-sm font-normal text-muted-foreground [overflow-wrap:anywhere]" data-testid={`meeting-attendees-${event.id}`}>
      <span id={attendeeListId}>
      {attendees.length === 0 ? "No linked external CRM attendee" : visibleAttendees.map((attendee, index) => (
        <Fragment key={attendee.personId ?? attendee.email}>
          {index > 0 ? "; " : null}
          {attendee.personId ? (
            <Link className="text-primary hover:underline" href={`/people/${attendee.personId}`}>
              {attendee.name}
            </Link>
          ) : attendee.name}
          {attendee.organizations.length ? ` (${attendee.organizations.map((org) => org.name).join(", ")})` : null}
        </Fragment>
      ))}
      </span>
      {attendees.length > 4 ? (
        <button
          type="button"
          className="ml-1 text-primary hover:underline focus-visible:outline focus-visible:outline-2"
          aria-expanded={expanded}
          aria-controls={attendeeListId}
          onClick={(click) => {
            click.stopPropagation();
            setExpandedMeetingId(expanded ? null : event.id);
          }}
        >
          {expanded ? "Show fewer" : `+${attendees.length - 4} more`}
        </button>
      ) : null}
      {event.inclusionReviewPending ? (
        <span className="mt-1 block text-xs text-amber-800">
          Inclusion review: no qualifying CRM person. Kept visible until you confirm archive.
        </span>
      ) : null}
    </div>
  );
}
