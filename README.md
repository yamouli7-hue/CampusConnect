# CampusConnect

CampusConnect is a React and Flask campus event hub backed by Supabase. It provides public Student and Organizer workspaces, event registration, capacity tracking, and attendee lists.

## Project layout

- `app.py` — Flask API, deployed from the repository root.
- `frontend/` — React/Vite application.
- `backend/migrations/001_registration_capacity.sql` — database functions and uniqueness constraint required for concurrent, capacity-safe registration.

## Local setup

### Apply the database migration

Before using registration or event edit/delete workflows, run `backend/migrations/001_registration_capacity.sql` in the Supabase SQL Editor. The unique index will fail if duplicate `(user_id, event_id)` rows already exist; inspect those rows before applying the migration again. The migration adds no event columns and uses invoker permissions.

### Start Flask

On Windows PowerShell, use the Python launcher (`py`) and the environment's interpreter directly. This also works when the `python` command is redirected to the Microsoft Store alias and avoids PowerShell activation-script policy issues.

```powershell
py -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
Copy-Item .env.example .env
# Fill SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY in .env, then:
.\.venv\Scripts\python.exe app.py
```

Flask listens locally on port 5000. If `py -m venv .venv` reports that no Python installation is available, install Python 3.13 or later and enable the Python Launcher. The `python` command is optional.

### Start React

1. In a second terminal, run `cd frontend`.
2. Run `npm ci`.
3. Run `npm run dev` and open the URL printed by Vite.

Vite proxies `/api` requests to `http://127.0.0.1:5000`. To use a different local Flask URL, set `FLASK_API_URL` before starting Vite. For a deployed frontend, set `VITE_API_BASE_URL` to the public Flask Render URL.

## Features

- Switch between Student and Organizer views and switch among existing `users` rows for the selected role. This is a public demo identity selector, not authentication.
- Students browse/filter/search events, register, view their registrations, and cancel a registration.
- Organizers create, edit, close/reopen, and delete their events and can view registered student emails and applicant counts.
- The app polls the API every 10 seconds and refreshes when the browser regains focus.
- Available seats are calculated from `events.capacity - registrations`; a null capacity means there is no seat limit.

The event schema currently stores only `title`, `capacity`, `status`, and `organizer_id`; the UI does not invent event dates, venues, or descriptions.

## API routes

- `GET /api/users?role=student|organizer`
- `GET /api/events` and `GET /api/events/<id>`
- `POST /api/events`, `PATCH /api/events/<id>`, `DELETE /api/events/<id>`
- `POST /api/registrations`, `DELETE /api/registrations/<event_id>?user_id=<uuid>`
- `GET /api/me/registrations?user_id=<uuid>`
- `GET /api/events/<id>/registrations?organizer_id=<uuid>`

## Deploy on Render

The root `render.yaml` defines both the Flask API and the static React frontend. Create/update a Render Blueprint from this repository. Enter `SUPABASE_URL` and `SUPABASE_PUBLISHABLE_KEY` privately when prompted. The frontend service receives the API host from the Blueprint. Apply the SQL migration in Supabase before testing registration workflows.

Never commit `.env` files or put a Supabase secret/service-role key in the frontend. This application intentionally has no authentication; supplied user/organizer IDs do not prove caller identity, so it is suitable only for the requested public/no-auth model.

## Verification

- Flask route workflows on Windows PowerShell: `.\.venv\Scripts\python.exe -m unittest discover -s backend\tests -v`
- Frontend production build: `cd frontend && npm ci && npm run build`

The Flask tests use an in-memory Supabase mock. They verify route behavior and simulated simultaneous calls; the SQL migration still needs to be applied to the actual Supabase project for database-level concurrency guarantees.
## Deploy the frontend on Vercel

1. Import the GitHub repository in Vercel.
2. Set **Root Directory** to `frontend` and enable the option to include files outside the root directory if Vercel asks. The API source does not need to be part of the frontend build.
3. Use Framework Preset `Vite`, Install Command `npm ci`, Build Command `npm run build`, and Output Directory `dist`. `frontend/vercel.json` supplies these settings and a SPA rewrite.
4. The repository includes the public Render origin in `frontend/.env.production`; Vite uses it when Vercel does not provide `VITE_API_BASE_URL`. You can set that variable in **Production**, **Preview**, and **Development** to override the file value.
5. Redeploy after adding or changing the variable because Vite embeds it at build time.

The exact Render host must be copied from the Render service Settings > Domains page. The example host above is a format example, not a verified service URL. The frontend rejects an unset production API URL and rejects non-HTTPS production API URLs. The Flask API allows cross-origin requests and handles JSON preflight requests.
