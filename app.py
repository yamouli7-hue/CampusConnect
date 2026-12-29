import os
from functools import wraps

from dotenv import load_dotenv
from flask import Flask, jsonify, request
from postgrest import APIError
from supabase import Client, create_client

load_dotenv()

app = Flask(__name__)

@app.before_request
def handle_preflight():
    if request.method == "OPTIONS":
        return "", 204

supabase_url = os.environ.get("SUPABASE_URL")
supabase_key = os.environ.get("SUPABASE_PUBLISHABLE_KEY")
if not supabase_url or not supabase_key:
    raise RuntimeError("SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY must be set")

supabase: Client = create_client(supabase_url, supabase_key)


@app.after_request
def add_cors_headers(response):
    response.headers["Access-Control-Allow-Origin"] = "*"
    response.headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS"
    response.headers["Access-Control-Allow-Headers"] = "Content-Type, Authorization"
    return response


def api_errors(view):
    @wraps(view)
    def wrapped(*args, **kwargs):
        try:
            return view(*args, **kwargs)
        except APIError:
            app.logger.exception("Supabase request failed")
            return jsonify({"error": "Database request failed"}), 500

    return wrapped


@app.route("/", methods=["GET"])
def index():
    return jsonify({"service": "CampusConnect API"})


@app.route("/api/events", methods=["GET", "OPTIONS"])
@api_errors
def list_events():
    response = supabase.table("events").select("*").execute()
    return jsonify(response.data)


@app.route("/api/events/<event_id>", methods=["GET", "OPTIONS"])
@api_errors
def get_event(event_id):
    response = (
        supabase.table("events")
        .select("*")
        .eq("id", event_id)
        .limit(1)
        .execute()
    )
    if not response.data:
        return jsonify({"error": "Event not found"}), 404
    return jsonify(response.data[0])


@app.route("/api/registrations", methods=["POST", "OPTIONS"])
@api_errors
def create_registration():
    payload = request.get_json(silent=True)
    if not isinstance(payload, dict):
        return jsonify({"error": "Request body must be a JSON object"}), 400

    user_id = payload.get("user_id")
    event_id = payload.get("event_id")
    if not user_id or not event_id:
        return jsonify({"error": "user_id and event_id are required"}), 400

    event_response = (
        supabase.table("events")
        .select("id,capacity")
        .eq("id", event_id)
        .limit(1)
        .execute()
    )
    if not event_response.data:
        return jsonify({"error": "Event not found"}), 404
    event = event_response.data[0]

    existing = (
        supabase.table("registrations")
        .select("id")
        .eq("user_id", user_id)
        .eq("event_id", event_id)
        .limit(1)
        .execute()
    )
    if existing.data:
        return jsonify({"error": "User is already registered for this event"}), 409

    capacity = event.get("capacity")
    if capacity is not None:
        count_response = (
            supabase.table("registrations")
            .select("id", count="exact")
            .eq("event_id", event_id)
            .execute()
        )
        if count_response.count is not None and count_response.count >= capacity:
            return jsonify({"error": "Event is full"}), 409

    try:
        created = (
            supabase.table("registrations")
            .insert({"user_id": user_id, "event_id": event_id})
            .select("*")
            .single()
            .execute()
        )
    except APIError as error:
        if getattr(error, "code", None) == "23505":
            return jsonify({"error": "User is already registered for this event"}), 409
        raise

    return jsonify(created.data), 201


@app.route("/api/me/registrations", methods=["GET", "OPTIONS"])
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
        registration["event"] = events_by_id.get(registration.get("event_id"))
    return jsonify(registrations)


@app.route(
    "/api/events/<event_id>/registrations", methods=["GET", "OPTIONS"]
)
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
    return jsonify(attendees_response.data)


if __name__ == "__main__":
    app.run(debug=True)


