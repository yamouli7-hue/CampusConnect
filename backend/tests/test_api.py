import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from types import SimpleNamespace

from postgrest import APIError
from httpx import ConnectError

import app as api_module


class FakeQuery:
    def __init__(self, database, table):
        self.database = database
        self.table_name = table
        self.action = "select"
        self.fields = "*"
        self.count_mode = None
        self.filters = []
        self.limit_count = None
        self.payload = None
        self.single_result = False

    def select(self, fields="*", count=None):
        self.fields, self.count_mode = fields, count
        return self

    def eq(self, field, value):
        self.filters.append((field, value))
        return self

    def in_(self, field, values):
        self.filters.append((field, set(values)))
        return self

    def limit(self, value):
        self.limit_count = value
        return self

    def insert(self, payload):
        self.action, self.payload = "insert", payload
        return self

    def single(self):
        self.single_result = True
        return self

    def execute(self):
        with self.database.lock:
            rows = self.database.tables[self.table_name]
            if self.action == "insert":
                row = dict(self.payload)
                if self.table_name == "events":
                    row.update({"id": f"event-{self.database.next_event}", "status": row.get("status", "open")})
                    self.database.next_event += 1
                else:
                    row.update({
                        "id": f"registration-{self.database.next_registration}",
                        "created_at": datetime.now(timezone.utc).isoformat(),
                    })
                    self.database.next_registration += 1
                rows.append(row)
                return SimpleNamespace(data=row if self.single_result else [row], count=None)

            selected = list(rows)
            for field, expected in self.filters:
                if isinstance(expected, set):
                    selected = [row for row in selected if row.get(field) in expected]
                else:
                    selected = [row for row in selected if row.get(field) == expected]
            if self.limit_count is not None:
                selected = selected[: self.limit_count]
            if self.count_mode:
                return SimpleNamespace(data=[], count=len(selected))

            output = []
            for row in selected:
                if self.fields == "*,users(id,email,role)":
                    user = next((item for item in self.database.tables["users"] if item["id"] == row["user_id"]), None)
                    output.append({**row, "users": user})
                elif self.fields == "*":
                    output.append(dict(row))
                else:
                    columns = [part.strip() for part in self.fields.split(",")]
                    output.append({column: row.get(column) for column in columns})
            if self.single_result:
                return SimpleNamespace(data=output[0] if output else None, count=None)
            return SimpleNamespace(data=output, count=None)


class FakeRpc:
    def __init__(self, database, name, params):
        self.database, self.name, self.params = database, name, params

    def execute(self):
        db, params = self.database, self.params
        with db.lock:
            event = next((item for item in db.tables["events"] if item["id"] == params["p_event_id"]), None)
            if event is None:
                raise APIError({"code": "P0002", "message": "event_not_found"})
            regs = db.tables["registrations"]
            if self.name == "campusconnect_register_event":
                if event["status"] == "closed":
                    raise APIError({"code": "P0001", "message": "event_closed"})
                if any(row["user_id"] == params["p_user_id"] and row["event_id"] == event["id"] for row in regs):
                    raise APIError({"code": "23505", "message": "duplicate_registration"})
                if event["capacity"] is not None and len([row for row in regs if row["event_id"] == event["id"]]) >= event["capacity"]:
                    raise APIError({"code": "23514", "message": "event_full"})
                row = {"id": f"registration-{db.next_registration}", "user_id": params["p_user_id"], "event_id": event["id"], "created_at": datetime.now(timezone.utc).isoformat()}
                db.next_registration += 1
                regs.append(row)
                return SimpleNamespace(data=row)
            if self.name == "campusconnect_unregister_event":
                row = next((item for item in regs if item["user_id"] == params["p_user_id"] and item["event_id"] == event["id"]), None)
                if row is None:
                    raise APIError({"code": "P0002", "message": "registration_not_found"})
                regs.remove(row)
                return SimpleNamespace(data=row)
            if self.name == "campusconnect_update_event":
                if event["organizer_id"] != params["p_organizer_id"]:
                    raise APIError({"code": "42501", "message": "not_event_organizer"})
                count = len([row for row in regs if row["event_id"] == event["id"]])
                if params["p_capacity"] is not None and params["p_capacity"] < count:
                    raise APIError({"code": "23514", "message": "capacity_below_registrations"})
                event.update({"title": params["p_title"], "capacity": params["p_capacity"], "status": params["p_status"]})
                return SimpleNamespace(data=dict(event))
            if self.name == "campusconnect_delete_event":
                if event["organizer_id"] != params["p_organizer_id"]:
                    raise APIError({"code": "42501", "message": "not_event_organizer"})
                db.tables["registrations"][:] = [row for row in regs if row["event_id"] != event["id"]]
                db.tables["events"].remove(event)
                return SimpleNamespace(data=True)
            raise AssertionError(self.name)


class FakeSupabase:
    def __init__(self):
        self.lock = threading.Lock()
        self.next_event = 2
        self.next_registration = 1
        self.tables = {
            "users": [
                {"id": "student-1", "email": "student1@example.edu", "role": "attendee"},
                {"id": "student-2", "email": "student2@example.edu", "role": "attendee"},
                {"id": "organizer-1", "email": "organizer@example.edu", "role": "organizer"},
            ],
            "events": [{"id": "event-1", "organizer_id": "organizer-1", "title": "Campus forum", "capacity": 2, "status": "open"}],
            "registrations": [],
        }

    def table(self, name):
        return FakeQuery(self, name)

    def rpc(self, name, params):
        return FakeRpc(self, name, params)


class ApiWorkflowTests(unittest.TestCase):
    def setUp(self):
        self.database = FakeSupabase()
        api_module.supabase = self.database
        api_module.app.config.update(TESTING=True)
        self.client = api_module.app.test_client()

    def test_student_registration_list_and_deregistration_restore_seat(self):
        created = self.client.post("/api/registrations", json={"user_id": "student-1", "event_id": "event-1"})
        self.assertEqual(created.status_code, 201)
        listed = self.client.get("/api/me/registrations?user_id=student-1")
        self.assertEqual(listed.status_code, 200)
        self.assertEqual(listed.get_json()[0]["event"]["seats_remaining"], 1)
        removed = self.client.delete("/api/registrations/event-1?user_id=student-1")
        self.assertEqual(removed.status_code, 200)
        event = self.client.get("/api/events/event-1").get_json()
        self.assertEqual(event["seats_remaining"], 2)

    def test_duplicate_full_and_closed_registrations_are_rejected(self):
        first = self.client.post("/api/registrations", json={"user_id": "student-1", "event_id": "event-1"})
        duplicate = self.client.post("/api/registrations", json={"user_id": "student-1", "event_id": "event-1"})
        second = self.client.post("/api/registrations", json={"user_id": "student-2", "event_id": "event-1"})
        self.assertEqual(first.status_code, 201)
        self.assertEqual(duplicate.status_code, 409)
        self.assertEqual(second.status_code, 201)
        full = self.client.post("/api/registrations", json={"user_id": "student-3", "event_id": "event-1"})
        self.assertEqual(full.status_code, 409)
        self.assertEqual(full.get_json()["error"], "Event is full")
        self.client.patch("/api/events/event-1", json={"organizer_id": "organizer-1", "title": "Campus forum", "capacity": 2, "status": "closed"})
        closed = self.client.post("/api/registrations", json={"user_id": "student-2", "event_id": "event-1"})
        self.assertEqual(closed.status_code, 409)
        self.assertEqual(closed.get_json()["error"], "Registration is closed for this event")

    def test_organizer_create_edit_roster_close_and_delete(self):
        created = self.client.post("/api/events", json={"organizer_id": "organizer-1", "title": "New seminar", "capacity": 3})
        self.assertEqual(created.status_code, 201)
        event_id = created.get_json()["id"]
        changed = self.client.patch(f"/api/events/{event_id}", json={"organizer_id": "organizer-1", "title": "Updated seminar", "capacity": 3, "status": "open"})
        self.assertEqual(changed.status_code, 200)
        self.client.post("/api/registrations", json={"user_id": "student-1", "event_id": event_id})
        roster = self.client.get(f"/api/events/{event_id}/registrations?organizer_id=organizer-1")
        self.assertEqual(roster.get_json()["registration_count"], 1)
        self.assertEqual(roster.get_json()["registrations"][0]["users"]["email"], "student1@example.edu")
        closed = self.client.patch(f"/api/events/{event_id}", json={"organizer_id": "organizer-1", "title": "Updated seminar", "capacity": 3, "status": "closed"})
        self.assertEqual(closed.status_code, 200)
        deleted = self.client.delete(f"/api/events/{event_id}?organizer_id=organizer-1")
        self.assertEqual(deleted.status_code, 204)
        self.assertNotIn(event_id, [row["id"] for row in self.database.tables["events"]])

    def test_simultaneous_registrations_never_overbook(self):
        self.database.tables["events"][0]["capacity"] = 1

        def register(user_id):
            with api_module.app.test_client() as client:
                return client.post("/api/registrations", json={"user_id": user_id, "event_id": "event-1"}).status_code

        with ThreadPoolExecutor(max_workers=2) as pool:
            statuses = list(pool.map(register, ["student-1", "student-2"]))
        self.assertEqual(sorted(statuses), [201, 409])
        self.assertEqual(len(self.database.tables["registrations"]), 1)

    def test_cors_preflight_allows_vercel_origins_and_api_methods(self):
        response = self.client.options("/api/registrations")
        self.assertEqual(response.status_code, 204)
        self.assertEqual(response.headers.get("Access-Control-Allow-Origin"), "*")
        allowed = response.headers.get("Access-Control-Allow-Methods", "")
        self.assertIn("PATCH", allowed)
        self.assertIn("DELETE", allowed)
    def test_users_role_switch_and_owner_checks(self):
        students = self.client.get("/api/users?role=student").get_json()
        self.assertEqual(len(students), 2)
        attendees = self.client.get("/api/users?role=attendee").get_json()
        self.assertEqual(len(attendees), 2)
        denied = self.client.patch("/api/events/event-1", json={"organizer_id": "student-1", "title": "Nope", "capacity": 2, "status": "open"})
        self.assertEqual(denied.status_code, 403)

    def test_unlimited_capacity_can_be_created_edited_and_registered(self):
        created = self.client.post("/api/events", json={"organizer_id": "organizer-1", "title": "Open campus day", "capacity": None})
        self.assertEqual(created.status_code, 201)
        event_id = created.get_json()["id"]
        self.assertIsNone(created.get_json()["seats_remaining"])
        changed = self.client.patch(f"/api/events/{event_id}", json={"organizer_id": "organizer-1", "title": "Open campus day, updated", "capacity": None, "status": "open"})
        self.assertEqual(changed.status_code, 200)
        for user_id in ("student-1", "student-2", "student-3"):
            response = self.client.post("/api/registrations", json={"user_id": user_id, "event_id": event_id})
            self.assertEqual(response.status_code, 201)
        event = self.client.get(f"/api/events/{event_id}").get_json()
        self.assertIsNone(event["seats_remaining"])
        self.assertEqual(event["registration_count"], 3)

    def test_invalid_json_and_invalid_capacity_return_client_errors(self):
        malformed = self.client.patch("/api/events/event-1", data="{", content_type="application/json")
        self.assertEqual(malformed.status_code, 400)
        boolean_capacity = self.client.post("/api/events", json={"organizer_id": "organizer-1", "title": "Bad capacity", "capacity": True})
        self.assertEqual(boolean_capacity.status_code, 400)

    def test_supabase_network_error_returns_json_502(self):
        original = api_module.supabase

        class BrokenSupabase:
            def table(self, _name):
                raise ConnectError("network unavailable")

        try:
            api_module.supabase = BrokenSupabase()
            response = self.client.get("/api/users")
            self.assertEqual(response.status_code, 502)
            self.assertIn("error", response.get_json())
        finally:
            api_module.supabase = original

    def test_unexpected_backend_error_returns_json_500(self):
        original = api_module.supabase

        class BrokenSupabase:
            def table(self, _name):
                raise RuntimeError("unexpected database client failure")

        try:
            api_module.supabase = BrokenSupabase()
            response = self.client.get("/api/users")
            self.assertEqual(response.status_code, 500)
            self.assertEqual(response.get_json(), {"error": "The request could not be completed"})
        finally:
            api_module.supabase = original

    def test_missing_registration_rpc_reports_required_migration(self):
        original = api_module.supabase

        class MissingMigrationSupabase:
            def rpc(self, _name, _params):
                raise APIError({
                    "code": "PGRST202",
                    "message": "Could not find the function public.campusconnect_register_event(p_event_id, p_user_id) in the schema cache",
                })

        try:
            api_module.supabase = MissingMigrationSupabase()
            response = self.client.post("/api/registrations", json={
                "user_id": "00000000-0000-0000-0000-000000000001",
                "event_id": "00000000-0000-0000-0000-000000000002",
            })
            self.assertEqual(response.status_code, 503)
            self.assertIn("001_registration_capacity.sql", response.get_json()["error"])
        finally:
            api_module.supabase = original


if __name__ == "__main__":
    unittest.main()
