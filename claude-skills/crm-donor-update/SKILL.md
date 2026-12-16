---
name: crm-donor-update
description: Record what we learned about a donor or prospect in Wildflower's CRM - notes, interests, ratings, contact details, affiliations, households, new people. Use when someone says "add that...", "she told us...", "new email", "add this person".
---

Load crm-basics first.

## Choose the right place

- **A story or context** ("she's moving to Denver", "he cares about rural schools because...") → create_note on the person, organization or household. Fix one with update_note; archive_note to remove. Don't overwrite a profile field with narrative.
- **A field the CRM tracks** (interests, capacity rating, enthusiasm, priority, region, connection status, owner) → update_person or update_organization, using list_lookups for allowed values. Report old → new.
- **Contact details** → create_email, create_phone_number, create_address (or the update_* versions). A new email pulls in that address's past mail automatically.
- **Roles** ("on the board of...", "now at X") → create_affiliation or update_affiliation; end an old role with an end date rather than removing it.
- **Family giving together** → create_household, then add_household_member for each person; remove_household_member when someone leaves; update_household to rename.
- **A call or email that happened** ("I called him today") → create_logged_contact.
- **A follow-up to do** → create_action_item (owner defaults to the person asking; due date if given).
- **Owner changes** → anyone can reassign, anonymous records included. The anonymous flag can only be changed by an admin or the record's owner.

## New people and organizations

search_records by name, email and website first. If create_person or create_organization returns duplicate_person or duplicate_organization, use the existing record. If it returns possibleDuplicates (a name match), show them and ask before resending with confirmDistinct. If the email already belongs to someone else, the person is created without it (emailNotAttached): say so.

## Clearing and archiving

You can clear a field or remove a link when asked ("she's no longer at Acme", "remove that phone"). Say what the old value was. Archive people and organizations (archive_person, archive_organization) rather than deleting; restoring is admin-only.
