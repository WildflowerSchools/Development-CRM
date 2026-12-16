---
name: crm-admin-cleanup
description: For CRM admins - find and merge duplicate people, organizations, opportunities or gifts in Wildflower's CRM, or dismiss false duplicates. Use when an admin asks about duplicates or merging.
---

Load crm-basics first. These tools appear only for admins; if they're missing, tell the person an admin needs to do it.

1. **Find:** find_duplicates returns the cleanup screen's list of likely duplicate people and organizations, each with a suggested merge. For a specific pair the admin names, resolve both with search_records and get_person_context. Show the candidates side by side: names, emails, websites, owners, giving, open opportunities, last activity.
2. **Decide with the admin** which record survives. Merging people, organizations or gifts is permanent: links move to the survivor and the duplicate is removed. Confirm the survivor in words before merging; this is the one CRM action that can't be undone from history.
3. **Merge:** merge_people, merge_organizations, merge_gifts, or merge_opportunities (archives the duplicates; donor, amount and money model must agree). If the server refuses, say why.
4. **Not duplicates:** dismiss_duplicate so the pair stops being flagged.
5. **Report** what merged into what, with links, and what was dismissed.
