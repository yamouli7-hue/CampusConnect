# CampusConnect API

A Flask API backed by Supabase. The service is configured to deploy on Render from the repository root.

## Local setup

1. Install Python 3.13 or later.
2. Create and activate a virtual environment.
3. Install dependencies with `pip install -r requirements.txt`.
4. Copy `.env.example` to `.env` and set `SUPABASE_URL` and `SUPABASE_PUBLISHABLE_KEY`.
5. Run `python app.py` for local development.

Never commit `.env` files or put Supabase secret/service-role keys in this project. Configure the two variables in Render's environment settings; `render.yaml` marks them as values to enter privately.

## API routes

| Method | Endpoint | Notes |
| --- | --- | --- |
| GET | `/api/events` | List events |
| GET | `/api/events/<id>` | Get one event |
| POST | `/api/registrations` | JSON body: `{"user_id":"<uuid>","event_id":"<uuid>"}`. Returns 201 when created and 409 for duplicate/full events. |
| GET | `/api/me/registrations?user_id=<uuid>` | List registrations and their event details |
| GET | `/api/events/<id>/registrations?organizer_id=<uuid>` | List attendees after comparing the supplied organizer ID with the event owner |

The API has no authentication. `user_id` and `organizer_id` are caller-supplied values, so they do not prove a caller's identity. The organizer comparison is not secure authorization without authentication. CORS allows requests from any origin. Supabase grants and Row Level Security still apply to the publishable key.

## Deploy on Render

1. Push this project to a GitHub repository.
2. In Render, create a Blueprint from that repository (or create a Python web service with the repository root as its root directory).
3. Set `SUPABASE_URL` and `SUPABASE_PUBLISHABLE_KEY` when prompted. Do not paste them into GitHub or commit `.env`.
4. Render uses `pip install -r requirements.txt` to build and `gunicorn app:app` to start the service. The `/` route is the health check.

The Render configuration is in `render.yaml`. The Python version is selected by `.python-version`.
