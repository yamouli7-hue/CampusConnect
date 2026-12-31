import os
from functools import wraps

from dotenv import load_dotenv
from flask import Flask, jsonify, request
from httpx import HTTPError
from postgrest import APIError
from supabase import Client, create_client

load_dotenv()

app = Flask(__name__)

supabase_url = os.environ.get("SUPABASE_URL")
supabase_key = os.environ.get("SUPABASE_PUBLISHABLE_KEY")
if not supabase_url or not supabase_key:
    raise RuntimeError("SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY must be set")

supabase: Client = create_client(supabase_url, supabase_key)


@app.before_request
def handle_preflight():
    if request.method == "OPTIONS":
        return "", 204


@app.after_request
def add_cors_headers(response):
    response.headers["Access-Control-Allow-Origin"] = "*"
    response.headers["Access-Control-Allow-Methods"] = "GET, POST, PATCH, DELETE, OPTIONS"
    response.headers["Access-Control-Allow-Headers"] = "Content-Type, Authorization"
    return response


def db_error_response(error):
    code = str(getattr(error, "code", "") or "")
    message = str(getattr(error, "message", "") or "")
    lowered = message.lower()

    if code == "PGRST202" and "campusconnect_" in lowered:
        return jsonify({"error": "CampusConnect database functions are missing. Apply backend/migrations/001_registration_capacity.sql in the Supabase SQL Editor, then retry."}), 503
    if code in {"22P02", "22003", "22023"}:
        return jsonify({"error": "Request contains an invalid identifier or value"}), 400
    if code == "23505" or "duplicate_registration" in lowered:
        return jsonify({"error": "User is already registered for this event"}), 409
    if "event_full" in lowered:
        return jsonify({"error": "Event is full"}), 409
    if "event_closed" in lowered:
        return jsonify({"error": "Registration is closed for this event"}), 409
    if code == "23514" or "capacity_below_registrations" in lowered:
        return jsonify({"error": "Event capacity or registration state conflicts with this change"}), 409
    if code == "P0002" or "event_not_found" in lowered or "registration_not_found" in lowered:
        return jsonify({"error": "Event or registration not found"}), 404
    if code == "42501" or "not_event_organizer" in lowered:
        return jsonify({"error": "Only the event organizer may change this event"}), 403

    app.logger.exception("Supabase request failed")
    return jsonify({"error": "Database request failed"}), 500


def api_errors(view):
    @wraps(view)
    def wrapped(*args, **kwargs):
        try:
            return view(*args, **kwargs)
        except APIError as error:
            return db_error_response(error)
        except HTTPError:
            app.logger.exception("Supabase service request failed")
            return jsonify({"error": "Supabase service is unavailable"}), 502
        except Exception:
            app.logger.exception("Unexpected API failure")
            return jsonify({"error": "The request could not be completed"}), 500

    return wrapped


def registration_count(event_id):
    response = (
        supabase.table("registrations")
        .select("id", count="exact")
        .eq("event_id", event_id)
        .execute()
    )
    return response.count or 0


def with_availability(event):
    result = dict(event)
    count = registration_count(result["id"])
    capacity = result.get("capacity")
    result["registration_count"] = count
    result["seats_remaining"] = max(capacity - count, 0) if capacity is not None else None
    return result


def organizer_exists(organizer_id):
    response = (
        supabase.table("users")
        .select("id,role")
        .eq("id", organizer_id)
        .limit(1)
        .execute()
    )
    if not response.data:
        return False
    return str(response.data[0].get("role", "")).casefold() == "organizer"


@app.route("/", methods=["GET"])
def index():
    return jsonify({"service": "CampusConnect API", "status": "ok"})


@app.route("/api/users", methods=["GET"])
@api_errors
def list_users():
    response = supabase.table("users").select("id,email,role").execute()
    role = request.args.get("role", "").strip().casefold()
    users = response.data
    if role:
        matching_roles = {"student", "attendee"} if role in {"student", "attendee"} else {role}
        users = [user for user in users if str(user.get("role", "")).strip().casefold() in matching_roles]
    return jsonify(users)


@app.route("/api/events", methods=["GET", "POST"])
@api_errors
def events_collection():
    if request.method == "GET":
        query = supabase.table("events").select("*")
        organizer_id = request.args.get("organizer_id")
        if organizer_id:
            query = query.eq("organizer_id", organizer_id)
        response = query.execute()
        return jsonify([with_availability(event) for event in response.data])

    payload = request.get_json(silent=True)
    if not isinstance(payload, dict):
        return jsonify({"error": "Request body must be a JSON object"}), 400
    organizer_id = payload.get("organizer_id")
    title = str(payload.get("title", "")).strip()
    capacity = payload.get("capacity")
    if not organizer_id or not title:
        return jsonify({"error": "organizer_id and title are required"}), 400
    if not organizer_exists(organizer_id):
        return jsonify({"error": "An organizer user is required"}), 400
    if capacity is not None and (isinstance(capacity, bool) or not isinstance(capacity, int) or capacity < 1 or capacity > 2147483647):
        return jsonify({"error": "capacity must be a positive integer or null"}), 400

    response = (
        supabase.table("events")
        .insert({"organizer_id": organizer_id, "title": title, "capacity": capacity, "status": "open"})
        .select("*")
        .single()
        .execute()
    )
    return jsonify(with_availability(response.data)), 201


@app.route("/api/events/<event_id>", methods=["GET", "PATCH", "DELETE"])
@api_errors
def event_item(event_id):
    if request.method == "GET":
        response = (
            supabase.table("events")
            .select("*")
            .eq("id", event_id)
            .limit(1)
            .execute()
        )
        if not response.data:
            return jsonify({"error": "Event not found"}), 404
        return jsonify(with_availability(response.data[0]))

    payload = request.get_json(silent=True)
    if payload is None:
        if request.data:
            return jsonify({"error": "Request body must be valid JSON"}), 400
        payload = {}
    if not isinstance(payload, dict):
        return jsonify({"error": "Request body must be a JSON object"}), 400
    organizer_id = payload.get("organizer_id") or request.args.get("organizer_id")
    if not organizer_id:
        return jsonify({"error": "organizer_id is required"}), 400

    existing = (
        supabase.table("events")
        .select("id,organizer_id,title,capacity,status")
        .eq("id", event_id)
        .limit(1)
        .execute()
    )
    if not existing.data:
        return jsonify({"error": "Event not found"}), 404
    event = existing.data[0]
    if event.get("organizer_id") != organizer_id:
        return jsonify({"error": "Only the event organizer may change this event"}), 403

    if request.method == "DELETE":
        supabase.rpc(
            "campusconnect_delete_event",
            {"p_event_id": event_id, "p_organizer_id": organizer_id},
        ).execute()
        return "", 204

    title = str(payload.get("title", event.get("title", ""))).strip()
    capacity = payload.get("capacity", event.get("capacity"))
    status = str(payload.get("status", event.get("status", "open"))).strip().casefold()
    if not title:
        return jsonify({"error": "title is required"}), 400
    if capacity is not None and (isinstance(capacity, bool) or not isinstance(capacity, int) or capacity < 1 or capacity > 2147483647):
        return jsonify({"error": "capacity must be a positive integer or null"}), 400
    if status not in {"open", "closed"}:
        return jsonify({"error": "status must be open or closed"}), 400

    response = supabase.rpc(
        "campusconnect_update_event",
        {
            "p_event_id": event_id,
            "p_organizer_id": organizer_id,
            "p_title": title,
            "p_capacity": capacity,
            "p_status": status,
        },
    ).execute()
    return jsonify(with_availability(response.data))


@app.route("/api/registrations", methods=["POST"])
@api_errors
def create_registration():
    payload = request.get_json(silent=True)
    if not isinstance(payload, dict):
        return jsonify({"error": "Request body must be a JSON object"}), 400
    user_id = payload.get("user_id")
    event_id = payload.get("event_id")
    if not isinstance(user_id, str) or not user_id.strip() or not isinstance(event_id, str) or not event_id.strip():
        return jsonify({"error": "user_id and event_id are required"}), 400

    event_response = supabase.table("events").select("id").eq("id", event_id).limit(1).execute()
    if not event_response.data:
        return jsonify({"error": "Event not found"}), 404

    try:
        response = supabase.rpc(
            "campusconnect_register_event",
            {"p_user_id": user_id, "p_event_id": event_id},
        ).execute()
    except APIError as error:
        if str(getattr(error, "code", "") or "") == "P0002" and "event_not_found" in str(getattr(error, "message", "") or "").lower():
            return jsonify({"error": "Supabase registration function is out of date. Re-run backend/migrations/001_registration_capacity.sql in the Supabase SQL Editor."}), 503
        raise
    return jsonify(response.data), 201


@app.route("/api/registrations/<event_id>", methods=["DELETE"])
@api_errors
def delete_registration(event_id):
    user_id = request.args.get("user_id")
    if not user_id:
        return jsonify({"error": "user_id query parameter is required"}), 400
    response = supabase.rpc(
        "campusconnect_unregister_event",
        {"p_user_id": user_id, "p_event_id": event_id},
    ).execute()
    return jsonify(response.data)


@app.route("/api/me/registrations", methods=["GET"])
@api_errors
def list_user_registrations():
    user_id = request.args.get("user_id")
    if not user_id:
        return jsonify({"error": "user_id query parameter is required"}), 400
    registrations_response = (
        supabase.table("registrations")
        .select("*")
        .eq("user_id", user_id)
        .execute()
    )
    registrations = registrations_response.data
    event_ids = list({item["event_id"] for item in registrations if item.get("event_id")})
    events_by_id = {}
    if event_ids:
        events_response = (
            supabase.table("events")
            .select("*")
            .in_("id", event_ids)
            .execute()
        )
        events_by_id = {event["id"]: event for event in events_response.data}
    for registration in registrations:
        event = events_by_id.get(registration.get("event_id"))
        registration["event"] = with_availability(event) if event else None
    return jsonify(registrations)


@app.route("/api/events/<event_id>/registrations", methods=["GET"])
@api_errors
def list_event_attendees(event_id):
    organizer_id = request.args.get("organizer_id")
    if not organizer_id:
        return jsonify({"error": "organizer_id query parameter is required"}), 400
    event_response = (
        supabase.table("events")
        .select("id,organizer_id")
        .eq("id", event_id)
        .limit(1)
        .execute()
    )
    if not event_response.data:
        return jsonify({"error": "Event not found"}), 404
    if event_response.data[0].get("organizer_id") != organizer_id:
        return jsonify({"error": "Only the event organizer may view attendees"}), 403
    attendees_response = (
        supabase.table("registrations")
        .select("*,users(id,email,role)")
        .eq("event_id", event_id)
        .execute()
    )
    return jsonify({"event_id": event_id, "registration_count": len(attendees_response.data), "registrations": attendees_response.data})


if __name__ == "__main__":
    debug_enabled = os.environ.get("FLASK_DEBUG", "").strip().casefold() in {"1", "true", "yes"}
    app.run(debug=debug_enabled)

