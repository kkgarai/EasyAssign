# Easy Assign

Created by **Kiran Kumar Garai** (kgarai@salesforce.com).

A Chrome extension that helps a manager assign Severity 1 cases in OrgCS. It suggests an engineer for each case, using a round robin that is aware of GHO handovers. The manager reviews the suggestion and clicks **Assign**. Nothing is assigned automatically.

## Links

- **Help & FAQ** (Slack canvas): https://salesforce.enterprise.slack.com/docs/T01G0063H29/F0D0UB4BKJ9
- **Feedback / report an error**: https://docs.google.com/forms/d/e/1FAIpQLSfAOi7rS5TL9cQ8FE6jDhbNsqQ_Iesd6o6GhCByLALyYp43qA/viewform
- Both links are also in the app header (**Help & FAQ**, **Feedback**).

## Install

You need Google Chrome, an OrgCS login (`https://orgcs.my.salesforce.com`) and your @salesforce.com Google account, all in the same Chrome profile.

### 1. Download

- Go to the [Releases page](https://github.com/kkgarai/EasyAssign/releases), open the latest release and download `Easy-Assign-vX.Y.Z.zip` under **Assets**.
- Or, on the repo home page, click **Code → Download ZIP**.

### 2. Unzip to a permanent folder

- Double-click the zip (macOS) or right-click → **Extract All** (Windows).
- Move the unzipped folder somewhere it will stay, for example `Documents/Easy Assign`. Chrome loads the extension from this folder every time, so do not delete, rename or move it later.
- Open the folder and check that `manifest.json` is directly inside it. If you see another folder inside instead, use that inner folder in the next step.

### 3. Load it in Chrome

1. Open a new tab and go to `chrome://extensions`.
2. Turn on **Developer mode** (switch at the top right).
3. Click **Load unpacked** (top left) and select the folder from step 2.
4. The **Easy Assign** card appears. If it shows **Errors**, check that you picked the folder that contains `manifest.json`.
5. Click the puzzle-piece icon in the Chrome toolbar and pin **Easy Assign**.

### 4. First run

1. Log in to OrgCS in the same Chrome profile.
2. Make sure your @salesforce.com Google account is signed in to Chrome or Google in the same profile (the shared sheet needs it).
3. Click the Easy Assign toolbar icon. The app opens in its own tab.
4. The header shows **✓ Your Name** when OrgCS works. A red **Sign In To OrgCS** means log in to OrgCS and click it again.
5. Pick your team's profile in **Profile**, or set one up in the **Setup** tab (see below).

### Update to a new version

1. Download and unzip the new release.
2. Replace the contents of your existing Easy Assign folder with the new files (same folder path).
3. In `chrome://extensions`, click the reload icon (↻) on the Easy Assign card, then reopen the app tab.

Profiles, rosters, rotation and the log live in the shared Google Sheet, so updating loses nothing.

### Uninstall

`chrome://extensions` → Easy Assign → **Remove**, then delete the folder.

The extension reads your existing OrgCS session cookie and calls the Salesforce REST API with it. There is no separate login. If the session expires, log in to OrgCS again and click **Refresh**.

## First-time setup (Setup tab)

The Setup tab fits the window, split 50/50: the top half holds the Scope and Managers cards side by side, the bottom half holds the Roster. Each list scrolls inside itself.

**Setup changes are local until you save.** Every edit in Setup (scope, managers, roster, roles, caps, order, Remove / Add Back, Reset Rotation) goes to a draft on this computer. The header shows **Unsaved (N)** with **Save To Web** and **Discard**. The Board and Assign keep using the saved web version until you click **Save To Web**. The draft survives closing the tab. If someone else saved the profile after you started, Save To Web asks before replacing their Scope, Managers and Roster; the web rotation, skip credits and today's counts are always kept. The rotation pointer carries over day to day until someone clicks **Reset Rotation**; a reset starts again from the top of the roster but keeps skip credits and counts, so skips, capacity, shift, backlog and Backup rules still apply. Queued changes are written to the Log on save.

1. **Scope.** Pick one or more **GEO** shifts, set **Max Sev-1 Capacity** (open Sev 1s, excluding Solution Provided) and **Max Backlog** (all open cases, any severity; default 15), and pick one or more Product & Topics. The GEO decides which cases are yours (see **Which cases show** below). Each case shows why it is on the Board. JP is left out everywhere. The Setup page opens with a ready check: GEO, Product & Topic, Roster and Saved To Web.
2. **Managers.** Select one or more managers, then click **Add managers' engineers to roster**. Their engineers are combined into one shared roster. Managers (anyone flagged as a manager in OrgCS or with active direct reports), swarm leads (any job title containing "Swarm Lead", such as Swarm Lead, Principal Swarm Lead and Senior Principal Swarm Lead), inactive users and frozen users are left out automatically. This also applies to sheet imports, and the check is repeated on every refresh, so someone who later becomes a manager or swarm lead is removed and logged.
3. **Import From Sheet (optional).** In the Roster card, click **Import From Sheet**. A popup takes a CSV file or a Google Sheet link with the columns `Email` (or `Name`), `Role` (Primary or Backup) and `Order`.
4. **Roster.**
   - Drag rows to set the order.
   - **Sort A–Z** re-sorts the whole roster by name: Primaries A–Z, then Backups A–Z. New engineers from a manager added later otherwise go to the bottom of the Primaries. The rotation continues after whoever got the last case. Goes to the draft until **Save To Web**.
   - Mark each engineer as Primary or Backup.
   - Set a per-engineer Sev-1 cap or backlog override if needed.
   - **Sort By Shift** re-sorts by shift start time (earliest first, e.g. AMER-EST before AMER-PST), A–Z within each shift; Primaries, then Backups; no shift last. A new roster is sorted this way automatically. Goes to the draft until **Save To Web**.
   - **Remove** opens a popup with a reason list (PTO / Leave, Sick, On Chat, Training, Meeting / Event, Escalation / Swarm Duty, Shift Change, High Backlog, Other) with a free-text box. **High Backlog** also writes the engineer's current backlog to the log, e.g. `Total 15 · Working 5 · Need More Info 3 · Solution Provided 2`. Pick a reason, type one, or both. The removal is logged and lasts until **Add Back**. To take someone off for good, use **Clear Roster** or rebuild the roster.
   - **Multi-select:** tick the checkboxes (Shift-click selects a range; the header box selects all). Then **Remove Selected** opens the same popup once, and every selected engineer gets the same reason. Each one is logged separately. **Add Back Selected** reverses removals in bulk.
5. **Shift Hours** (Roster card). Every `Engineer_Shift__c` value is 8 AM–5 PM, Monday to Friday, in its region's time zone: AMER-PST = America/Los_Angeles, AMER-EST = America/New_York, AMER-LATAM = America/Mexico_City, EMEA = Europe/London, IST and APAC-INDIA = Asia/Kolkata, APAC-ANZ = Australia/Sydney (JAPAN is excluded). The zone comes from the shift, not from the engineer's own time zone, because India-based AMER and EMEA teams work AMER and EMEA hours. Daylight saving is handled automatically. No new or Returning case goes to anyone in the last 60 minutes of their shift (editable) or when they are off shift; a Returning case whose engineer is ending or off shift goes to the rotation as New. Engineers with no shift are treated as always on. Tags show **Off Shift** and **Ends In 45m**. Manual **Assign To…** still works, with a warning. Hours and zones can be changed per shift; changes go to the draft until **Save To Web**.
6. **Manage Profiles** (header) lists every shared profile with its **Roster Id** and who saved it last. From there you can **Open**, **Rename**, **Duplicate** or **Delete** a profile, create a **New Blank Profile**, or **Save Current As…** a copy. Rename keeps the same Roster Id. Deleting removes the profile for everyone; the log is kept.

## Shared storage (Google Sheet)

> **This copy is already connected to the team's shared store. Just load it (chrome://extensions → Developer mode → Load unpacked) and be signed in to OrgCS and your @salesforce.com Google account in that Chrome profile. The deploy steps below are only for someone setting up a separate store.**

Easy Assign stores profiles and the log in one shared Google Sheet. Every manager reads and writes the same profiles, so they all see the same roster, rotation, skip credits, today's counts and log.

Create a new, empty Google Sheet (for example **Easy Assign – Shared Store**). The script creates the tabs Profiles, Roster, Log and Live on the first call.

One-time deploy (the sheet owner). The script must be **bound to the sheet**, so its only Google permission is "this one spreadsheet":

1. Open the shared sheet, then **Extensions → Apps Script**. Do not use script.google.com → New project; a standalone script needs access to all your spreadsheets.
2. Paste `apps-script/Code.gs` into `Code.gs`, and set `SHEET_ID` at the top to your sheet's ID (the part between `/d/` and `/edit` in its URL).
3. **Project Settings → Show "appsscript.json" manifest file in editor**. Paste in `apps-script/appsscript.json`. It allows only `spreadsheets.currentonly` (this spreadsheet) and `userinfo.email` (to know who is calling).
4. **Deploy → New deployment → Web app**, with **Execute as: Me** and **Who has access: Anyone within Salesforce**. Authorize. The consent screen must say only "View and manage spreadsheets that this application has been installed in" and "See your primary Google Account email address". If it asks for anything else, stop.
5. Put the `/exec` URL into `src/config.js` as `SHARED_URL`, then load the folder in chrome://extensions (Developer mode → Load unpacked).

Security model:

- The script can read and write this one sheet. It cannot see or open any other file in the owner's Drive, Gmail or Calendar.
- Only signed-in @salesforce.com Google accounts can call it, enforced by Google and checked again in the script.
- Optional allowlist: put emails in column A of the **Access** tab, and then only those people can call it.
- Users never get access to the sheet or to the owner's Drive. They can only use the fixed operations: list, get, save or delete profile, append log, read log.
- To check: in the script, **Overview → Project OAuth Scopes** shows the two scopes. To revoke everything, go to **Deploy → Manage deployments → Archive**.

How it behaves:

- The header badge shows the Roster Id and **Saved** (or **Unsaved (N)**, where N is the number of Setup areas that differ from the saved version; hover to see which). Hover over it to see the version, who saved last and when. While a draft exists, a yellow banner above the Board says the Board uses the saved version, with a **Review In Setup** button.
- **Roster Id:** every profile gets a stable id (`R-001`, `R-002`, …) on its first save. It is the first column of the **Profiles** and **Roster** tabs and the last column of **Log**, so rows from one roster are easy to filter. Rename keeps it; Duplicate and Save As get a new one. Older sheets are upgraded automatically on the first call after redeploy.
- The sheet has three tabs: **Profiles** (the data, with a version number), **Roster** (a readable copy of each roster) and **Log** (append-only). Edit rosters in the tool, not in the sheet.
- Every save sends the version it started from. If someone else saved in between, the save is rejected, their version is loaded, and you are asked to redo the change. Nothing is overwritten silently.
- **Assign** reloads the latest rotation first and records the assignment on it, so two managers working at once do not move the pointer backwards.
- Every refresh (manual, or the 5-minute auto-refresh) reloads the shared profile, so changes by others show up.
- If a log entry cannot be sent, it is kept on this computer and sent with the next entry.
- If the sheet cannot be reached when the app opens, it shows an error. There is no local copy to fall back to, so rotations cannot drift apart.
- Theme and filters are per person and stay local.

## Board tab

The forecasted engineer's name is coloured by rule: purple = Returning, blue = next in rotation, amber = Backup, red = no eligible engineer.


- The board lists Sev 1 cases that are owned by a queue, match the selected Product & Topics and Success Plans, and are in scope for the selected GEO.
- **Unassigned Cases** has three sections: **Selected GEO**, **Reopened** (Sev 1s reopened in the last 2 hours, any GEO, in a queue or held by someone who is not an active roster engineer, tagged Owner: X) and **All Sev-1s** (Selected GEO + Reopened + cases sent to other GEOs, the last with "No Forecasted Engineer").
- **Next Up** on the bar shows who the next New case goes to. The Team Capacity panel shows where the rotation continues from and whether Backups are in.
- **Confirm Each Assign** (on by default, this browser only): untick to assign the suggested engineer in one click. Out-of-turn picks always ask.
- A case someone else is assigning right now shows "X Is Assigning…" (needs the latest Apps Script).
- Use the **All / New / Returning** filter at the top. **All** lists every case, with each one tagged **New** or **Returning** (Returning means GHO). The other two show only that type, and the counts update on every refresh. The forecast does not change with the filter.
- Each case row shows: tag, case number, age, subject, account, Product & Topic, the forecasted engineer with the reason, **Assign**, and **Assign to…**.
- Reopened cases are listed first, then Returning, then New, oldest created first.
- **Auto-refresh** (on by default) scans every 5 minutes, even when the tab is in the background, as long as the tab stays open. When a scan finds cases that were not on the board in the previous scan, it shows a desktop notification (count, New/Returning split, case numbers) and a toast, and puts the count in the tab title. Clicking the notification opens the board. The first scan after opening the app or switching profile only sets the baseline. Auto-refresh only reads; it never assigns.
- The left column holds two panes, **Unassigned Cases** and **Assignments (Last 12 h)**. Together they always fill the window height: with both open they get 50% each, and collapsing one (click its header) gives all the space to the other. Collapse state is remembered.
- **Assignments (Last 12 h)** (left column, lower pane) lists every Sev 1 (any Product & Topic, Success Plan and GEO, tagged with its GEO) that a roster engineer (everyone from the selected managers' teams) was given in the last 12 hours **and still owns**, by anyone, tagged New or Returning, with the reason and whether it came via Easy Assign or OrgCS. Cases moved back to the queue drop off. It follows the filter.
- Every case assigned outside Easy Assign (OrgCS, Omni) to a roster engineer counts +1, whatever its GEO. New and Reopened ones also give one skip in the rotation (like a manual pick), so whoever was next stays next; Returning ones give no skip. Each is counted once and logged as `assign-external`. Next Up, Skip, At Sev-1 Capacity and High Backlog tags also show in the Setup roster.
- The **theme button** in the header cycles System (follows macOS), Light and Dark (pure black).
- The **Team Capacity** sidebar is fixed on the right and stays in view while you scroll; long rosters scroll inside it. Each engineer shows active/cap with a colour bar (green, amber at two-thirds, red at the cap), last-12 h New and Returning counts (from OrgCS), Skip ×N with when it expires, total open Sev 1s, status chips, and the **Next up** marker. **Available** hides engineers who are removed, inactive, frozen or full. **Collapse** folds it sideways into a slim strip on the right so the Board gets the full width; click the strip to expand it. Both choices are remembered.
- If the OrgCS write works but the shared sheet save fails, the row shows "Sheet sync pending" and the rotation change is saved on the next refresh (not counted as an outside assignment).

## Assignment rules

| Rule | Behaviour |
|---|---|
| Capacity | Every open Sev 1 owned by the engineer counts, except those in `Solution Provided`. An engineer at the cap is skipped. |
| Returning case | A queue-owned case that a roster engineer held during **their own previous shift** (shift hours in the shift's time zone, previous working day; Monday → Friday; holidays from Setup → Shift Hours are skipped like weekends). Engineers without a shift use the calendar day. If several did, the latest Friday handler gets it. If nobody on the roster had it on that day (for example it was created on Saturday or Sunday), the first roster engineer who handled it over the weekend gets it. Ownership earlier today does not count: a case moved back to the queue is unassigned and belongs to nobody. Holds shorter than 5 minutes (pass-through transfers) are ignored. Product & Topic changes do not matter; non-roster handlers make it New. Every forecast shows the reason (who, why, which day), plus a **Next Option** (another roster engineer who also handled it) when there is one. If the owner is unavailable, it goes to the rotation as New. The rotation does not move for Returning. |
| Returning owner unavailable | If that engineer was removed, is inactive or frozen, or is at Sev-1 capacity or has a high backlog, the case is treated as New and goes to the rotation. |
| New case | Round robin from a saved pointer. The pointer carries over between days. Engineers who were removed, inactive, frozen, off shift, at Sev-1 capacity or above Max Backlog (High Backlog) are skipped. |
| Reopened case | Reopened in the last 2 hours: assigned exactly like a New case (same roster, rotation, +1 and skip rules). |
| Backup | Backups stay out until every Primary has had a New (or Reopened) case today or is unavailable. Then Primaries and Backups share one round robin until the day resets. |
| Manual override | The chosen engineer gets +1 and a skip credit tied to that case. Whoever was next up stays next up. The next time the rotation reaches the credited engineer, it skips them once. |
| 12 h window | Only assignments from the last 12 hours count toward +1 and skips. A case moved back to the queue or to someone else undoes its +1 and skip. |
| Day | The day (for Backups) follows the roster's main shift time zone. The rotation pointer does not reset. |

### Which cases show (GEO)

Checked in this order:

1. JP region or JP shift: never shown.
2. Reopened less than 2 hours ago: every GEO (Reopened section).
3. A Case Routing Log entry set a shift (any Transfer Reason): that shift decides.
4. Created less than 2 hours ago: every GEO ("New Sev 1 · Open To All (time left)").
5. `Preferred_Shift__c` (whatever `GHO__c` says): that shift decides.
6. No shift: every GEO.

A case whose shift is not in your GEO moves to **All Sev-1s** with the reason.

### Assign safety

When you click **Assign**, the extension:

1. Re-reads the case. If it is no longer owned by a queue (or, for a reopened case, by the person shown at the last refresh), it stops and shows who took it.
2. Re-checks that the engineer is active, not frozen, under Sev-1 capacity and not above Max Backlog.
3. Updates `OwnerId`.
4. Re-reads the case to confirm the owner changed.

If anything fails, a pop-up says the case was **not** assigned, why, and what to do, with an **Open Case In OrgCS** button. If OrgCS blocks the owner change because a lookup field on the case fails its lookup filter (`FIELD_FILTER_VALIDATION_EXCEPTION`), for example **Product Feature** (`CaseReportingTaxonomy__c`), the pop-up names the field and its current value and lets you pick a new value. The list comes from OrgCS and follows the field's lookup filter. **Save Field & Assign** writes only that field, logs the old and new value (`case-field`), then assigns again. Nothing else on the case is changed.
5. Posts on the case's Chatter feed (internal users only), mentioning the engineer and their manager:

   > Hi @Engineer, A New Sev-1 case has been assigned to you. Please prioritise!!!
   > SLA : Met
   > FYI: @Manager
   > Thanks!!!

   **New** or **Returning** follows the assignment. **SLA** shows the exact value of the case's Initial Response status (`SE_Initial_Response_Status__c`), such as Met, Violated or Completed After Violation. Only **In Progress** adds a time: the time left to the Response Target (`SE_Target_Response__c`), for example `In Progress (2h 16m)`. A blank status shows Not Set. If the post fails, the assignment stays, the error is shown and logged as `chatter-failed`.

If a trigger, flow or Omni overrides the change, the failure is shown and logged.

## Log tab

The log records every assignment (rule, suggested engineer, who clicked) and every roster change. Use **Export CSV** to download it.

## Tests

```
npm test
```

These are Node unit tests for the assignment logic, the GEO mapping and CSV parsing. They have no dependencies.

## Files

```
manifest.json
src/background/sw.js   opens the app tab
src/core/sf.js         REST access via the OrgCS session cookie
src/core/data.js       OrgCS queries and the assign flow
src/core/engine.js     rotation, GHO, capacity, override logic (pure)
src/core/geo.js        GEO mapping
src/core/store.js      profiles, cache, log (local or shared)
src/core/shared.js     Google Sheet web app client
apps-script/Code.gs    Apps Script for the shared Google Sheet
src/core/csv.js        sheet import and CSV export
src/ui/app.*           Setup, Board and Log screens
tests/                 unit tests
docs/PLAN.md           design plan
```

## Where data is stored

Profiles, rosters, rotation and the log live only in the shared Google Sheet. Only personal settings (theme, filters, collapse state) and a 7-day lookup cache stay on each computer. The re-check before writing prevents double assignment.

## Working Together (Several Managers At Once)

- Everyone on a profile shares one copy in the Google Sheet. Saves are versioned and locked, so nobody overwrites anyone.
- **Live sync**: every 20 seconds (60 s in a background tab) the app checks the sheet. If someone saved (an assignment, a roster change), your board updates at once with "synced · <who> updated <time>". The 5-minute OrgCS refresh is unchanged.
- **Re-check on Assign**: when you click Assign, the app loads the latest copy first. If the suggestion changed, it asks "Was X, now Y — assign to Y instead?".
- **Claim lock**: while you assign, the case and the engineer are held for you for up to 90 seconds in a hidden **Live** tab of the same sheet. Anyone else trying the same case or engineer sees "<name> is assigning … right now".
- **● N Online** in the header shows who has this profile open (hover for names).
- Needs the current `apps-script/Code.gs` deployed (Manage deployments → Edit → New version). With an older script, Assign still works without the lock and the **● N Online** badge is hidden. No new scopes: it uses the same sheet only.

## Success Plan

- **Setup → 1. Scope → Success Plan** (field `Case_Support_level__c`). Multi-select: tick one or more plans this roster covers, e.g. Signature Success, Premier, Premier+, Partner Premier, Standard. **(No Plan)** covers cases with the field blank. Chosen plans show as chips under the field; click a chip to remove it. **Clear** unticks all, which means every plan.
- It is part of the profile scope like Product & Topic: it goes to the draft and is shared on **Save To Web**. Cases outside the chosen plans are left out of the Board and the forecast. Assignments (Last 12 h) shows every Sev 1 a roster engineer got, whatever the plan.
- The Board title shows the plan scope, and each case shows its plan under the Account.

## Themes

- The theme button cycles **System → Light → Dark**. System (default) follows your computer's setting and switches live. Dark is pure black (#000) with thin grey borders and bright accents.

- The OrgCS session is shown top right: **✓ Your Name** when it works, a red **Sign In To OrgCS** when it does not. Click it to check again.
- Setup: click the **▾** on 1. Scope / 2. Managers or 3. Roster to collapse that half; the other half takes the space. Remembered per user.
- Opening the Board loads it automatically when it is empty (first open, profile switch, after Save To Web).
- **Alert + Sound** (Board toolbar, on by default): when a refresh (auto or manual) adds cases that were not on the Board after the previous refresh, a pop-up appears at the top of the page listing them (case, New/Returning, subject, suggested engineer) with **Show On Board**, a short chime plays, and a desktop notification is sent. Those rows are highlighted until the next refresh. No alert on the first load, after a profile switch or after Save To Web (the Board changed, not the queue). Chrome needs one click on the page before it allows sound.
- **Time zones**: every time saved to the shared sheet (Log, Profiles "Updated at") is UTC text, e.g. `2026-12-29T10:15:00Z`, in columns headed **Time (UTC)** / **Updated at (UTC)**. The app shows times in your computer's time zone with the zone name (e.g. "29 Dec 2026, 3:45 pm IST"); hover a Log time to see it in UTC. **Export CSV** has both a UTC and a local time column.
- **Log → Time Zone**: pick how Log times are shown (Computer, UTC, Los Angeles, New York, Mexico City, London, Kolkata, Sydney). Saved only in this browser, never in the shared sheet; stored times stay UTC. Export CSV uses the same choice for its local-time column.
- The Unsaved badge compares your draft with the saved version. If they match (changes undone, or the same change already saved), the draft is dropped automatically and the badge goes back to **Saved**.
- **Routing Log check:** a queued case counts as handed to a GEO when its latest **Case Routing Log** has Transfer Reason **GHO**, **GEO Locate** or **Timezone** (target = the log's new Preferred Shift), even if the GHO checkbox on the case is not ticked. Otherwise the GHO checkbox + Preferred Shift rule applies. The Board hint shows e.g. "GHO To APAC (Routing Log)".
- **Remove reasons** include **DNA (Do Not Assign)**.
- **Remove / Add Back take effect at once**: they are saved straight to the shared sheet (no Save To Web needed) and the Board re-plans immediately, for every manager on the next sync. Other Setup edits still wait for Save To Web.
- **Unassigned Cases → Selected GEO / All Sev-1s** (choice saved in this browser): Product & Topic and Success Plan always apply; this switch only changes the GEO filter. **Selected GEO** = the normal Board with forecasts. **All Sev-1s** adds cases handed (GHO / GEO Locate / Timezone) to a GEO you did not pick; they show **No Forecasted Engineer** with the reason, take no rotation turn, and **Assign To…** (after one confirm) counts as a manual pick (+1, skipped once). JP stays out. New-case alerts cover Selected GEO only.
- Every unassigned case shows a **GEO: X** tag: the shift it was handed to, else its Support Region, else **GEO: Blank**. Hover for the source.
- **Assignments that do not stick are undone.** Every assignment (Easy Assign or OrgCS) is watched for **12 hours**. If the case is moved back to the queue or to someone else in that time, the engineer loses that +1 for today and the skip credit it gave (logged as `assign-undone`). If it went to another roster engineer, that engineer is counted instead.
- **Moved after assignment:** every assignment (Easy Assign or OrgCS) is tracked for 3 days. If the case later goes back to the queue or to another engineer, the first engineer's +1 (if today) and skip credit are removed, logged as `assign-undone`; a later roster owner is counted afresh.
