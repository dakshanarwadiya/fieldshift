# Fieldshift

Fieldshift is an offline field-service app for a fictional dispatch office in Pune and Nagpur. A dispatcher creates and assigns a job. The assigned technician can take it offline, record what they did, close the browser and sync when they reconnect. If dispatch has already changed the job, both versions of the work remain available for review. Six sample orders are included.

## Public demo

[Open Fieldshift](https://fieldshift-daksha.vercel.app/). The Angular app and Python API share one Vercel project. Each browser profile receives a seven-day practice office for fictional data. Open two tabs in the **same regular browser profile** to try dispatch and field work together. Another profile receives a separate office. For offline use, open the app online first and wait for **Available offline**. Reconnect within the lifetime of that office using the same profile and address.

## Run locally on Windows

1. Double-click `start-local.cmd` in the project folder.
2. Open **http://127.0.0.1:8137/** in a regular Chrome or Edge profile. Use the same address each time so the browser can find its saved work.
3. Wait for **Available offline** before disconnecting. Press **Ctrl+C** in the launcher window when you want to stop the office.

The installation includes the built Angular frontend. The Python API also serves the frontend, so the app has one address. No hosting account, API key, subscription, or paid service is required. Both views use a shared fictional office. The local role switch is for demonstrations. The launcher listens only on this computer.

On another machine, install Python 3.12+, then run the following commands from this folder. A Windows installation with `uv` can also run `start-local.cmd` directly to fetch its dependencies on first use.

```powershell
py -3.12 -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
.\start-local.cmd
```

If PostgreSQL command-line tools are on PATH at first launch, the launcher creates a dedicated PostgreSQL office in `.local/pgdata` on loopback port 55438. With no PostgreSQL installation it uses a file-backed SQLite office. A previously created SQLite office reopens on subsequent launches. Use `start-local.cmd --sqlite` to choose SQLite explicitly. Use `--configured-db` only when intentionally selecting a dedicated database via `DATABASE_URL`. Keep the contents of `.local` private.

## Run a job from dispatch to completion

1. Choose **Dispatcher → New work order**. Enter the job, site, area, asset and brief. Assign it to Leena Patil and select **Create work order**. The new order opens on the board.
2. In a second tab at the same address, choose **Technician**, then choose **Leena Patil** in **Acting technician**. Select the new job and wait for **Available offline**.
3. Disconnect only the technician tab using DevTools → Network → Offline. Type a note. A draft is saved on this device for this office, technician and job. Choose **Save completion** when the work is finished. Restore the connection and watch the job move from **Waiting to sync** to **Completed**.
4. In the dispatcher window choose **Sync now** to see the technician's exact note. The work log labels server receipt and device save times separately.

Creation and reassignment require an online office. If dispatch loses the creation confirmation, reopen **New work order** in the same browser profile and choose **Retry creation**. The server returns the same ticket, including if you have closed the original tab.

## Try a conflicting offline completion

1. In the **Technician** view, select **WO-1042 · Inspect dock sensor**. Mira is the initial assignee. Leave this browser tab open.
2. Open a second tab in the same browser profile at the same address. Switch that tab to **Dispatcher**. Both tabs should show the same office.
3. In the technician tab only, set Chrome or Edge DevTools → Network to **Offline**. Enter a completion note and choose **Save completion**. Check that the work log shows the saved note and the pending count increases.
4. In the online dispatcher window, reassign WO-1042 to Arjun Kale. Restore the technician tab’s network. The note syncs automatically. The dispatcher sees the new assignment and Mira’s note together.
5. Choose **Keep assignment** or **Accept completion** in the dispatcher work log. Both choices preserve Mira’s original note. To see the other path, take WO-1043 offline, save a completion, and reconnect without a reassignment. That job should complete automatically.

The service worker caches the application files. IndexedDB holds the last work-order snapshot and any saved completions. An unsent note stays in the browser profile until the server acknowledges its unique operation ID. Opening the app online, returning to its tab, or choosing **Sync now** retries delivery. After all tabs have been closed, reopen the same profile to resume sending. Clearing site data or discarding a private browsing session can erase unsent device work.

Each database has a permanent office ID. If you switch from PostgreSQL to a separate SQLite office at the same address, each office has its own device cache and pending work. Returning to the original office resumes its queue. When upgrading an old browser profile with pending work but no office ID, reopen the app online and confirm the original office before sending. An older tab's queued notes stay on the device during this handover.

## How conflicting changes are handled

Each completion records the assignment version the technician saw, plus a unique identifier for the submission. The API checks both inside a database transaction. A matching version completes the job. A changed version keeps the current job state and records the note for dispatcher review. If a confirmation is lost and the device submits the same completion again, the API returns the existing record. The device removes the entry from its queue only after it verifies the returned note.

## Development and checks

The client uses Angular, TypeScript, the Angular service worker and IndexedDB. The API uses Python, FastAPI and SQLAlchemy with SQLite and PostgreSQL support. Frontend dependencies are pinned by `frontend/package-lock.json`.

From the project root on Windows, use the following commands. The frontend has been tested with Node 26 and npm 11. The browser suite starts its own disposable local office on a free port and leaves your demo data alone.

```powershell
.\.venv\Scripts\python.exe -m unittest discover -s backend/tests -v
cd frontend
npm ci
npm run typecheck
npm run build
npx playwright install chromium
npm run test:offline
```

The backend suite runs on SQLite by default. With PostgreSQL's command-line tools installed, run `.\.venv\Scripts\python.exe backend/qa/postgres_checks.py --load` from the project root. This starts a disposable PostgreSQL instance, runs both database suites, checks duplicate submissions across eight workers and measures twenty full-board reads at four workers on 1,000 synthetic jobs. The timings cover the local API and database, excluding network travel and browser rendering. You may also supply your own disposable PostgreSQL database to the unit suite via `FIELDSHIFT_TEST_POSTGRES_URL`.

The browser suite accepts `QA_CHROMIUM_EXECUTABLE` for an existing Chromium installation and `FIELDSHIFT_PYTHON` for another compatible Python environment. It exercises an offline browser restart, retries after lost receipts, job creation, crew handoffs, independent queues, Unicode text and recovery of previously saved work.

## Hosting

The repository root is the Vercel project root. The FastAPI preset serves `main.py`; the build copies the production Angular bundle to `public/`. The production project uses a dedicated Neon Free PostgreSQL resource in Singapore. Configure `DATABASE_URL` and a stable random `FIELDSHIFT_SESSION_SECRET` (at least 32 bytes) in Vercel, along with the bare hostname in `FIELDSHIFT_PUBLIC_HOST`. Hosted mode requires PostgreSQL. The local launcher can also use SQLite.

The hosted demo signs an HTTP-only, secure browser cookie. A visitor's first write creates a private office. Each office can hold 32 orders and 96 completion notes. New offices reclaim storage from expired offices as needed. Idle tabs suspend routine board polling, and locally queued completions can still retry when the connection returns.

To check an authorized public release, run `node qa/live.mjs https://fieldshift-daksha.vercel.app` in the frontend folder. The check creates an isolated synthetic job and verifies offline reopening, reconnection, exact note delivery and visitor isolation.
