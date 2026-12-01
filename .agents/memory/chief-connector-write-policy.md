---
name: Chief-of-staff connector write scope
description: User-approved non-deletion boundary for the delegated CRM connector.
---

The chief-of-staff connector may create/edit CRM records and use existing
reversible archives, but must never delete. Keep its six existing read tools'
names and arguments unchanged.

**Why:** The user explicitly requested “allow write to archive. but not delete”
and the same team-user permissions, validation and business rules as the app.

The admin feedback tools may clear review/admin notes with the screen's normal
null/empty semantics, but must never clear or edit the original report.

**Why:** The user requested exactly the admin feedback screen's validation and
shared write path, limited to status and admin notes.

**How to apply:** Extend only through canonical app commands with atomic,
connector-attributed audit history. If an area cannot safely share that boundary,
leave it out and explain the missing shared boundary rather than duplicating its
business rules or granting more access.
