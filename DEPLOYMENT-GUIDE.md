# SKYNET Flight & MAWB Tracking Management System — Deployment Guide

> **Live connection (Dec 2026):** stats, history and the duplicate check now read the
> "Flight Data" tab **directly from Google Sheets every 5 seconds** (the sheet is shared
> "Anyone with the link – Viewer"). Nothing to deploy for that.
> Submitting a new MAWB goes through Apps Script. This app shares ONE Web App with the
> MAWB-Tracking-Dashboard: in that Apps Script project add a new file **FormEntry.gs**
> (paste this repo's `FormEntry.gs`), paste the dashboard's latest `backend/Code.gs`
> (it routes `submit`/`check`/`bootstrap`/`history` to FormEntry.gs), then
> **Deploy → Manage deployments → Edit → New version → Deploy**. The URL stays the same.


## Files in this package

| File | Purpose |
|---|---|
| `index.html` | Application page (header, stats, form, history, popups) |
| `style.css` | SKYNET red/black/grey 3D glass design, responsive layout |
| `script.js` | Form logic, duplicate MAWB warning, history, stats, API calls |
| `FormEntry.gs` | Apps Script backend for new-MAWB submit (added to the SAME project as the dashboard's Code.gs) |
| `skynet-logo.png` | Transparent SKYNET logo (keep it in the same folder as index.html) |

Google Sheet: `https://docs.google.com/spreadsheets/d/1rWzSKMDgVVw5oTzHWPXJI4Kz6vioGanmeN8BsFfCuyo/edit`

---

## Step 1: Create the Apps Script project
1. Open the Google Sheet above with the Google account that **owns** it.
2. Go to **Extensions → Apps Script**. A new script project opens.
3. Rename the project (top-left) to `SKYNET MAWB Backend`.

## Step 2: Add Code.gs
1. Delete everything in the default `Code.gs` file.
2. Paste the full contents of `Code.gs` from this package.
3. Click **Save** (💾).

## Step 3: Connect the spreadsheet
The Spreadsheet ID is already set at the top of `Code.gs`:
```js
const SPREADSHEET_ID = '1rWzSKMDgVVw5oTzHWPXJI4Kz6vioGanmeN8BsFfCuyo';
```
You don't need to change anything unless you move to another sheet.

## Step 4: Run initializeSheet()
1. In the function dropdown (toolbar), select **initializeSheet**.
2. Click **Run**.

This creates the **Flight Data** worksheet (if missing), adds the 12 headers (A–L), makes the header row red, freezes it, and formats the columns as **plain text**. The plain-text format keeps MAWB leading zeros and stops Google from converting `01-Dec-26` into a different date format.

## Step 5: Authorize Google permissions
On the first run Google asks for permission:
1. Click **Review permissions** and choose your account.
2. If you see "Google hasn't verified this app", click **Advanced → Go to SKYNET MAWB Backend (unsafe)**. This is normal for your own scripts.
3. Click **Allow**.
4. Check the **Execution log**: it should say `Worksheet "Flight Data" created with headers.`

## Step 6: Deploy as a Web App
1. Click **Deploy → New deployment**.
2. Click the ⚙️ gear next to "Select type" and choose **Web app**.
3. Set:
   - Description: `SKYNET MAWB API v1`
   - **Execute as: Me** (your account, so the script can write to the sheet)
   - **Who has access: Anyone**. This is required so the browser page can call the API. The sheet itself stays private.
4. Click **Deploy**, then copy the **Web app URL**. It ends with `/exec`.

Quick test: open `YOUR_URL?action=ping` in a browser. You should see:
`{"message":"SKYNET Flight & MAWB API is running.","success":true}`

## Step 7: Put the Web App URL in script.js
Open `script.js` and replace the placeholder on line ~11:
```js
API_URL: 'PASTE_YOUR_WEB_APP_URL_HERE',
```
with your URL, for example:
```js
API_URL: 'https://script.google.com/macros/s/AKfycb..../exec',
```
Save the file.

## Step 8: Open the application
- **Local:** keep all 5 files in one folder and double-click `index.html` (works in Chrome and Edge).
- **For the team / mobile (recommended):** host the folder on GitHub Pages, Netlify or any web server, then share the link. It works on desktop, tablet, Android and iPhone.

The header dot should show **Live · synced HH:MM**. If you see a yellow "Setup required" banner, Step 7 isn't done yet.

## Step 9: Test a new MAWB submission
1. Fill in all required fields (*), e.g. Sector `DEL-SYD`, Flight `AI 302`, MAWB `098-12345675`, Bags `12`, Weight `245.5`, Status `Transit`.
2. Under MAWB you should see **"✓ MAWB Number is available"**.
3. Click **Submit Data**. A confirmation preview opens. Click **Confirm & Submit**.
4. The success popup should say: *"Congratulations! Your Flight & MAWB Data has been successfully submitted to Google Sheets."*

## Step 10: Test duplicate MAWB detection
1. Type the same MAWB again, also with different spaces, hyphens or case (e.g. `09812345675` or `098 1234 5675`).
2. About half a second after you stop typing, the red popup appears:
   **"WARNING! This MAWB Number already exists in the database."**
   It shows the existing record (MAWB, Full Date, Sector, Flight, Final Bags, Final Weight, Status and the sheet row number), plus a **Duplicate Record Found** warning button.
3. Options:
   - **Change MAWB No.**: close the popup and edit the number.
   - **Cancel Submission**: clear the duplicate MAWB. Nothing is saved.
4. Even if two people submit the same MAWB at the same moment, the backend checks again inside a **LockService** lock, so only the first one is saved and the second one gets the same warning.

## Step 11: Test Latest 10 Submission History
- The newest record shows first, highlighted green right after submission.
- Use **Search MAWB Number**, **Search Flight**, **Sector** and **Status** filters. A search covers the whole sheet and shows the latest 10 matches.
- Click **Refresh** to reload. The page also auto-refreshes every 2 minutes.

## Step 12: Verify the data in Google Sheets
Open the **Flight Data** tab and check:
- Each submission is a new row (existing rows are never changed).
- MAWB keeps its leading zeros, e.g. `000-12345678`.
- Dates use `DD-MMM-YY` (e.g. `01-Dec-26`) and times use `HH:MM` 24-hour.
- Statistics cards match the sheet totals.

---

## Updating the backend later
If you change `Code.gs`, go to **Deploy → Manage deployments → ✏️ Edit → Version: New version → Deploy**. The URL stays the same, so you don't need to change `script.js`.

## Validation rules (frontend + backend)
| Field | Rule |
|---|---|
| Full Date | Required |
| Sector | Required, letters/numbers/`- / & ( ) . ,`, saved in UPPERCASE |
| Flight | Required, letters/numbers/space/`-`/`/`, saved in UPPERCASE |
| MAWB No. | Required, 8–20 letters/digits (spaces and hyphens allowed and ignored when comparing). Must not already exist. |
| Final Bags | Whole number |
| Final Weight | Number, up to 3 decimals (KG) |
| Departure / Arrival | Optional. If a date is entered, the time is required too (and vice versa). Arrival cannot be before Departure. |
| Status | One of: Accepted, Departed, Arrived, Delivered, Pending, Off Load, Manifest (old "Offload" rows are still counted as Off Load), Transit |
| Remarks | Optional, max 500 characters |

## Security notes
- No passwords or API keys are in the frontend. All sheet access happens inside Apps Script.
- The API can only **add** records and **read** them. There is no edit or delete endpoint, so nobody can modify or delete records through the app.
- Text starting with `=`, `+`, `-` or `@` is stored as plain text, never as a formula.
- Keep the Google Sheet shared only with the people who need it. **Do not make it publicly editable.**
- Anyone who has the Web App URL can add entries, so share the app link only within the team.

## Troubleshooting
| Problem | Fix |
|---|---|
| "Cannot reach Google Apps Script" | Check the URL in `script.js` (it must end with `/exec`) and that access is set to **Anyone**. |
| "Unexpected response from server" | The deployment needs Google sign-in. Redeploy with **Who has access: Anyone**. |
| Changes to Code.gs not taking effect | Deploy a **New version** (see "Updating the backend later"). |
| Logo not showing | Keep `skynet-logo.png` in the same folder as `index.html`. |
