import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, jsonBody } from "./api";

const roleLabels = { student: "Student", organizer: "Organizer" };
const normalizeRole = (value) => {
  const normalized = String(value || "").trim().toLowerCase();
  return normalized === "attendee" ? "student" : normalized;
};
const statusIsClosed = (event) => String(event.status || "open").toLowerCase() === "closed";
const formatDate = (value) => {
  if (!value) return "No date stored";
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? value : new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(date);
};
const formatStamp = (value) => {
  if (!value) return "";
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? value : new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(date);
};

function Icon({ children, className = "" }) {
  return <span className={`material-symbols-outlined ${className}`} aria-hidden="true">{children}</span>;
}

function App() {
  const [role, setRole] = useState("student");
  const [activeUserId, setActiveUserId] = useState(() => localStorage.getItem("campusconnect-student") || "");
  const [users, setUsers] = useState([]);
  const [events, setEvents] = useState([]);
  const [registrations, setRegistrations] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [toast, setToast] = useState("");
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("all");
  const [studentView, setStudentView] = useState("browse");
  const [editingEvent, setEditingEvent] = useState(null);
  const [detailEvent, setDetailEvent] = useState(null);
  const [attendeeEvent, setAttendeeEvent] = useState(null);
  const [attendees, setAttendees] = useState([]);
  const [attendeeQuery, setAttendeeQuery] = useState("");
  const [attendeeLoading, setAttendeeLoading] = useState(false);
  const [formError, setFormError] = useState("");
  const refreshSequence = useRef(0);

  const currentUser = users.find((user) => user.id === activeUserId && normalizeRole(user.role) === role) || null;
  const registrationEventIds = useMemo(() => new Set(registrations.map((item) => item.event_id)), [registrations]);
  const organizerEvents = useMemo(
    () => role === "organizer" ? events.filter((event) => event.organizer_id === activeUserId) : events,
    [events, role, activeUserId],
  );

  const refresh = useCallback(async (silent = false) => {
    const sequence = ++refreshSequence.current;
    if (!silent) setLoading(true);
    try {
      const [people, eventRows] = await Promise.all([
        api(`/api/users?role=${role}`),
        api("/api/events"),
      ]);
      if (sequence !== refreshSequence.current) return;
      const rolePeople = Array.isArray(people) ? people : [];
      setUsers((previous) => [...previous.filter((user) => normalizeRole(user.role) !== role), ...rolePeople]);
      setEvents(Array.isArray(eventRows) ? eventRows : []);

      const savedId = localStorage.getItem(`campusconnect-${role}`) || "";
      const selected = rolePeople.find((person) => person.id === activeUserId)
        || rolePeople.find((person) => person.id === savedId)
        || rolePeople[0]
        || null;
      const selectedId = selected?.id || "";
      if (selectedId !== activeUserId) setActiveUserId(selectedId);
      if (selectedId) localStorage.setItem(`campusconnect-${role}`, selectedId);

      if (role === "student" && selectedId) {
        const mine = await api(`/api/me/registrations?user_id=${encodeURIComponent(selectedId)}`);
        if (sequence !== refreshSequence.current) return;
        setRegistrations(Array.isArray(mine) ? mine : []);
      } else {
        setRegistrations([]);
      }
      setError("");
    } catch (loadError) {
      if (sequence === refreshSequence.current) setError(loadError.message || "Could not load CampusConnect data.");
    } finally {
      if (sequence === refreshSequence.current) setLoading(false);
    }
  }, [activeUserId, role]);

  useEffect(() => {
    refresh();
    const interval = window.setInterval(() => {
      if (document.visibilityState === "visible") refresh(true);
    }, 10000);
    const onFocus = () => refresh(true);
    window.addEventListener("focus", onFocus);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener("focus", onFocus);
    };
  }, [refresh]);

  useEffect(() => {
    if (!attendeeEvent || !currentUser) return undefined;
    const refreshAttendeeRows = async () => {
      try {
        const result = await api(`/api/events/${encodeURIComponent(attendeeEvent.id)}/registrations?organizer_id=${encodeURIComponent(currentUser.id)}`);
        setAttendees(result?.registrations || []);
      } catch (refreshError) {
        setError(refreshError.message || "Could not refresh registered students.");
      }
    };
    const interval = window.setInterval(() => {
      if (document.visibilityState === "visible") refreshAttendeeRows();
    }, 10000);
    const onFocus = () => refreshAttendeeRows();
    window.addEventListener("focus", onFocus);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener("focus", onFocus);
    };
  }, [attendeeEvent?.id, currentUser?.id]);
  useEffect(() => {
    if (!toast) return undefined;
    const timer = window.setTimeout(() => setToast(""), 3200);
    return () => window.clearTimeout(timer);
  }, [toast]);

  const changeRole = (nextRole) => {
    if (nextRole === role) return;
    setRole(nextRole);
    setActiveUserId(localStorage.getItem(`campusconnect-${nextRole}`) || "");
    setQuery("");
    setFilter("all");
    setStudentView("browse");
  };

  const chooseUser = (nextId) => {
    setActiveUserId(nextId);
    localStorage.setItem(`campusconnect-${role}`, nextId);
  };

  const runAction = async (key, operation, successMessage) => {
    setBusy(key);
    setError("");
    try {
      await operation();
      setToast(successMessage);
      await refresh(true);
      return true;
    } catch (actionError) {
      setError(actionError.message || "The request could not be completed.");
      return false;
    } finally {
      setBusy("");
    }
  };

  const registerFor = async (event) => {
    if (!currentUser) return;
    const ok = await runAction(`registration-${event.id}`, () => api("/api/registrations", {
      method: "POST",
      ...jsonBody({ user_id: currentUser.id, event_id: event.id }),
    }), `Registered for “${event.title}”.`);
    if (ok) setDetailEvent(null);
  };

  const cancelRegistration = async (event) => {
    if (!currentUser) return;
    const ok = await runAction(`registration-${event.id}`, () => api(
      `/api/registrations/${encodeURIComponent(event.id)}?user_id=${encodeURIComponent(currentUser.id)}`,
      { method: "DELETE" },
    ), `Registration cancelled for “${event.title}”.`);
    if (ok) setDetailEvent(null);
  };

  const saveEvent = async (values) => {
    if (!currentUser) return;
    const isEditing = Boolean(editingEvent);
    const path = isEditing ? `/api/events/${encodeURIComponent(editingEvent.id)}` : "/api/events";
    const payload = { ...values, organizer_id: currentUser.id };
    setFormError("");
    setBusy("event-save");
    try {
      await api(path, { method: isEditing ? "PATCH" : "POST", ...jsonBody(payload) });
      setEditingEvent(null);
      setToast(isEditing ? "Event changes saved." : "Event published.");
      await refresh(true);
    } catch (saveError) {
      setFormError(saveError.message || "Could not save the event.");
    } finally {
      setBusy("");
    }
  };

  const changeEventStatus = async (event) => {
    const nextStatus = statusIsClosed(event) ? "open" : "closed";
    await runAction(`event-${event.id}`, () => api(`/api/events/${encodeURIComponent(event.id)}`, {
      method: "PATCH",
      ...jsonBody({ organizer_id: currentUser.id, title: event.title, capacity: event.capacity, status: nextStatus }),
    }), nextStatus === "closed" ? "Event closed to new registrations." : "Event reopened for registrations.");
  };

  const deleteEvent = async (event) => {
    if (!window.confirm(`Delete “${event.title}” and its registrations? This cannot be undone.`)) return;
    await runAction(`event-${event.id}`, () => api(
      `/api/events/${encodeURIComponent(event.id)}?organizer_id=${encodeURIComponent(currentUser.id)}`,
      { method: "DELETE" },
    ), "Event and registrations deleted.");
  };

  const openAttendees = async (event) => {
    setAttendeeEvent(event);
    setAttendeeQuery("");
    setAttendeeLoading(true);
    try {
      const result = await api(`/api/events/${encodeURIComponent(event.id)}/registrations?organizer_id=${encodeURIComponent(currentUser.id)}`);
      setAttendees(result?.registrations || []);
    } catch (loadError) {
      setError(loadError.message || "Could not load registered students.");
      setAttendees([]);
    } finally {
      setAttendeeLoading(false);
    }
  };

  const availableEvents = events.filter((event) => !statusIsClosed(event) && (event.seats_remaining == null || event.seats_remaining > 0));
  const filteredEvents = events.filter((event) => {
    const closed = statusIsClosed(event);
    const full = !closed && event.seats_remaining != null && event.seats_remaining <= 0;
    const matchesFilter = filter === "all" || (filter === "open" && !closed && !full) || (filter === "full" && full) || (filter === "closed" && closed);
    const organizer = users.find((user) => user.id === event.organizer_id)?.email || "";
    const matchesQuery = !query.trim() || `${event.title} ${organizer}`.toLowerCase().includes(query.trim().toLowerCase());
    return matchesFilter && matchesQuery;
  });
  const myRegistrations = registrations.map((registration) => ({
    ...registration,
    event: events.find((event) => event.id === registration.event_id) || registration.event,
  }));
  const totalOrganizerRegistrations = organizerEvents.reduce((sum, event) => sum + Number(event.registration_count || 0), 0);

  return (
    <div className="app-shell">
      <header className="topbar">
        <a className="brand" href="#top" aria-label="CampusConnect home">
          <span className="brand-mark"><Icon>school</Icon></span>
          <span className="brand-copy"><strong>CampusConnect</strong><small>University Event Hub</small></span>
        </a>
        <div className="topbar-controls">
          <span className="switch-label">View as</span>
          <div className="role-switch" role="tablist" aria-label="Switch dashboard role">
            {Object.entries(roleLabels).map(([value, label]) => (
              <button key={value} role="tab" aria-selected={role === value} className={role === value ? "role-tab active" : "role-tab"} onClick={() => changeRole(value)}>
                <Icon>{value === "student" ? "school" : "campaign"}</Icon>{label}
              </button>
            ))}
          </div>
          <label className="user-select-wrap">
            <span className="sr-only">Choose {roleLabels[role]} user</span>
            <Icon>person</Icon>
            <select value={activeUserId} onChange={(event) => chooseUser(event.target.value)} aria-label={`Choose ${roleLabels[role]} user`}>
              {users.filter((user) => normalizeRole(user.role) === role).map((user) => <option key={user.id} value={user.id}>{user.email}</option>)}
            </select>
          </label>
        </div>
      </header>

      <main id="top" className="page-wrap">
        {error && <div className="alert error-alert" role="alert"><Icon>error</Icon><span>{error}</span><button className="icon-button" onClick={() => setError("")} aria-label="Dismiss error"><Icon>close</Icon></button></div>}
        {loading ? <LoadingState /> : role === "student" ? (
          <StudentDashboard
            events={filteredEvents}
            users={users}
            totalEvents={events.length}
            availableCount={availableEvents.length}
            registrations={myRegistrations}
            registrationEventIds={registrationEventIds}
            activeUser={currentUser}
            query={query}
            setQuery={setQuery}
            filter={filter}
            setFilter={setFilter}
            view={studentView}
            setView={setStudentView}
            busy={busy}
            onRegister={registerFor}
            onCancel={cancelRegistration}
            onDetails={setDetailEvent}
          />
        ) : (
          <OrganizerDashboard
            activeUser={currentUser}
            events={organizerEvents}
            totalRegistrations={totalOrganizerRegistrations}
            busy={busy}
            onCreate={() => { setFormError(""); setEditingEvent({ mode: "create" }); }}
            onEdit={(event) => { setFormError(""); setEditingEvent(event); }}
            onToggleStatus={changeEventStatus}
            onDelete={deleteEvent}
            onAttendees={openAttendees}
          />
        )}
      </main>

      {detailEvent && <EventDetailsModal
        event={events.find((event) => event.id === detailEvent.id) || detailEvent}
        organizerEmail={users.find((person) => person.id === detailEvent.organizer_id)?.email}
        registered={registrationEventIds.has(detailEvent.id)}
        busy={busy === `registration-${detailEvent.id}`}
        onClose={() => setDetailEvent(null)}
        onRegister={() => registerFor(detailEvent)}
        onCancel={() => cancelRegistration(detailEvent)}
      />}
      {editingEvent && <EventFormModal
        event={editingEvent.mode === "create" ? null : editingEvent}
        busy={busy === "event-save"}
        error={formError}
        onClose={() => { setEditingEvent(null); setFormError(""); }}
        onSave={saveEvent}
      />}
      {attendeeEvent && <AttendeesModal
        event={attendeeEvent}
        rows={attendees}
        query={attendeeQuery}
        setQuery={setAttendeeQuery}
        loading={attendeeLoading}
        onClose={() => setAttendeeEvent(null)}
      />}
      {toast && <div className="toast" role="status"><Icon>check_circle</Icon>{toast}</div>}
      <footer className="page-footer"><span>CampusConnect</span><span>Data refreshes automatically every 10 seconds</span><button className="text-button" onClick={() => refresh()}><Icon>refresh</Icon>Refresh now</button></footer>
    </div>
  );
}

function LoadingState() {
  return <div className="loading-state" role="status"><span className="spinner" /><span>Loading campus events…</span></div>;
}

function Metric({ icon, label, value, note }) {
  return <article className="metric-card"><div className="metric-head"><span>{label}</span><Icon>{icon}</Icon></div><strong className="metric-value">{value}</strong><small>{note}</small></article>;
}

function StudentDashboard({ events, users, totalEvents, availableCount, registrations, registrationEventIds, activeUser, query, setQuery, filter, setFilter, view, setView, busy, onRegister, onCancel, onDetails }) {
  return <section className="dashboard-stack">
    <div className="hero-row">
      <div className="hero-copy"><p className="eyebrow">Your campus, in motion</p><h1>Explore campus events</h1><p>Discover events shared by university organizers and keep your registrations together.</p></div>
      <div className="metric-grid two"><Metric icon="calendar_month" label="Campus events" value={totalEvents} note="Published in the event hub" /><Metric icon="event_available" label="Open for registration" value={availableCount} note="Seats currently available" /></div>
    </div>
    <nav className="section-tabs" aria-label="Student sections">
      <button className={view === "browse" ? "section-tab active" : "section-tab"} onClick={() => setView("browse")}><Icon>explore</Icon>Browse events</button>
      <button className={view === "registrations" ? "section-tab active" : "section-tab"} onClick={() => setView("registrations")}><Icon>confirmation_number</Icon>My registrations <span className="count-pill">{registrations.length}</span></button>
    </nav>
    {view === "browse" ? <>
      <div className="browse-toolbar">
        <div className="filter-pills" aria-label="Filter events">
          {[['all', 'All events'], ['open', 'Open'], ['full', 'Full'], ['closed', 'Closed']].map(([value, label]) => <button key={value} className={filter === value ? "filter-pill active" : "filter-pill"} onClick={() => setFilter(value)}>{label}</button>)}
        </div>
        <label className="search-box"><Icon>search</Icon><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search event or organizer…" aria-label="Search events" />{query && <button type="button" className="icon-button" onClick={() => setQuery("")} aria-label="Clear search"><Icon>close</Icon></button>}</label>
      </div>
      {events.length ? <div className="event-grid">{events.map((event, index) => <StudentEventCard key={event.id} event={event} index={index} organizerEmail={users.find((person) => person.id === event.organizer_id)?.email} registered={registrationEventIds.has(event.id)} busy={busy === `registration-${event.id}`} onDetails={onDetails} onRegister={onRegister} onCancel={onCancel} />)}</div> : <EmptyState icon="search_off" title="No matching events" detail="Try another search or choose a different event filter." />}
    </> : <section className="registrations-panel"><div className="panel-heading"><div><h2>Your registrations</h2><p>Registered under {activeUser?.email || "the selected student"}.</p></div><span className="count-pill large">{registrations.length} total</span></div>{registrations.length ? <div className="registration-list">{registrations.map((registration) => <article className="registration-row" key={registration.id}><span className="registration-icon"><Icon>confirmation_number</Icon></span><div className="registration-main"><strong>{registration.event?.title || "Event"}</strong><span>{registration.event?.status || "Event"} · Registered {formatStamp(registration.created_at)}</span></div><div className="registration-capacity"><strong>{registration.event?.registration_count ?? "—"} registered</strong><span>{registration.event?.seats_remaining == null ? "No seat limit" : `${registration.event.seats_remaining} seats left`}</span></div><button className="button secondary small" disabled={busy === `registration-${registration.event_id}`} onClick={() => onCancel(registration.event || { id: registration.event_id, title: "this event" })}>{busy === `registration-${registration.event_id}` ? "Working…" : "Cancel registration"}</button></article>)}</div> : <EmptyState icon="confirmation_number" title="No registrations yet" detail="Browse campus events and register to see them here." />}</section>}
  </section>;
}

function StudentEventCard({ event, index, organizerEmail, registered, busy, onDetails, onRegister, onCancel }) {
  const closed = statusIsClosed(event);
  const full = !closed && event.seats_remaining != null && event.seats_remaining <= 0;
  const seats = event.seats_remaining;
  const actionLabel = closed ? "Registration closed" : full ? "Event full" : registered ? "Cancel registration" : "Register now";
  return <article className="event-card">
    <div className={`event-art art-${index % 4}`} aria-hidden="true"><div className="art-orbit orbit-one" /><div className="art-orbit orbit-two" /><Icon>{index % 3 === 0 ? "auto_awesome" : index % 3 === 1 ? "diversity_3" : "lightbulb"}</Icon></div>
    <div className="event-card-body"><div className="event-card-meta"><span className="organizer-tag"><Icon>groups</Icon>{event.organizer?.email || event.organizer_email || organizerEmail || "Campus organizer"}</span>{registered && <span className="status-chip success"><Icon>check</Icon>Registered</span>}</div><h2>{event.title}</h2><div className="event-facts"><span><Icon>confirmation_number</Icon>{Number(event.registration_count || 0)} registered</span><span><Icon>event_seat</Icon>{seats == null ? "No seat limit" : `${seats} seats left`}</span></div><div className="event-card-footer"><span className={`status-chip ${closed ? "muted" : full ? "warning" : "success"}`}>{closed ? "Closed" : full ? "Full" : "Open"}</span><button className="button secondary small" onClick={() => onDetails(event)}>View details</button></div><div className="event-quick-action">{registered ? <button className="text-button danger-text" disabled={busy} onClick={() => onCancel(event)}>{busy ? "Working…" : "Cancel registration"}</button> : <button className="text-button" disabled={busy || closed || full} onClick={() => onRegister(event)}>{busy ? "Working…" : actionLabel}<Icon>arrow_forward</Icon></button>}</div></div>
  </article>;
}

function OrganizerDashboard({ activeUser, events, totalRegistrations, busy, onCreate, onEdit, onToggleStatus, onDelete, onAttendees }) {
  const openEvents = events.filter((event) => !statusIsClosed(event));
  const openCount = openEvents.filter((event) => event.seats_remaining == null || event.seats_remaining > 0).length;
  const hasUnlimitedSeats = events.some((event) => !statusIsClosed(event) && event.seats_remaining == null);
  const seatsLeft = hasUnlimitedSeats ? "∞" : openEvents.reduce((sum, event) => sum + Number(event.seats_remaining || 0), 0);
  return <section className="dashboard-stack">
    <div className="organizer-heading"><div className="hero-copy"><p className="eyebrow">Organizer workspace</p><h1>Manage your events</h1><p>Create an event, keep capacity current, and review the students registered under {activeUser?.email || "this organizer"}.</p></div><button className="button primary" onClick={onCreate}><Icon>add</Icon>Create event</button></div>
    <div className="metric-grid four"><Metric icon="event_note" label="Events created" value={events.length} note="In your portfolio" /><Metric icon="groups" label="Registrations" value={totalRegistrations} note="Across your events" /><Metric icon="event_available" label="Open events" value={openCount} note="Accepting registrations" /><Metric icon="event_seat" label="Seats available" value={seatsLeft} note="Across open events" /></div>
    <section className="manage-section"><div className="panel-heading"><div><h2>Your event portfolio</h2><p>Changes appear on the student dashboard automatically.</p></div><span className="sync-label"><span className="sync-dot" />Auto-refresh on</span></div>
      {events.length ? <div className="manage-list">{events.map((event) => <OrganizerEventRow key={event.id} event={event} busy={busy === `event-${event.id}`} onEdit={onEdit} onToggleStatus={onToggleStatus} onDelete={onDelete} onAttendees={onAttendees} />)}</div> : <EmptyState icon="event_busy" title="No events yet" detail="Create your first event to make it available to students." action={<button className="button primary" onClick={onCreate}><Icon>add</Icon>Create event</button>} />}
    </section>
  </section>;
}

function OrganizerEventRow({ event, busy, onEdit, onToggleStatus, onDelete, onAttendees }) {
  const closed = statusIsClosed(event);
  const count = Number(event.registration_count || 0);
  const capacity = event.capacity == null ? null : Number(event.capacity);
  const full = !closed && event.seats_remaining != null && event.seats_remaining <= 0;
  const fill = capacity ? Math.min(100, (count / capacity) * 100) : 0;
  return <article className="manage-row"><div className="manage-event-title"><span className="manage-icon"><Icon>event</Icon></span><div><strong>{event.title}</strong><span className="muted-line">{event.id}</span></div></div><div className="manage-status"><span className={`status-chip ${closed ? "muted" : full ? "warning" : "success"}`}>{closed ? "Closed" : full ? "Full" : "Open"}</span></div><div className="manage-capacity"><div className="capacity-label"><strong>{count}</strong><span> / {capacity == null ? "No limit" : `${capacity} registrations`}</span></div>{capacity != null && <div className="progress-track"><span style={{ width: `${fill}%` }} /></div>}<small>{event.seats_remaining == null ? "No seat limit" : `${event.seats_remaining} seats remaining`}</small></div><div className="manage-actions"><button className="icon-action" onClick={() => onAttendees(event)} title="View registered students" aria-label={`View registered students for ${event.title}`}><Icon>group</Icon></button><button className="icon-action" onClick={() => onEdit(event)} title="Edit event" aria-label={`Edit ${event.title}`}><Icon>edit</Icon></button><button className="icon-action" disabled={busy} onClick={() => onToggleStatus(event)} title={closed ? "Reopen registration" : "Close registration"} aria-label={closed ? `Reopen ${event.title}` : `Close ${event.title}`}><Icon>{closed ? "lock_open" : "lock"}</Icon></button><button className="icon-action danger" disabled={busy} onClick={() => onDelete(event)} title="Delete event" aria-label={`Delete ${event.title}`}><Icon>delete</Icon></button></div></article>;
}

function EmptyState({ icon, title, detail, action }) {
  return <div className="empty-state"><span className="empty-icon"><Icon>{icon}</Icon></span><h3>{title}</h3><p>{detail}</p>{action}</div>;
}

function ModalFrame({ title, subtitle, onClose, children, wide = false }) {
  useEffect(() => {
    const onKey = (event) => event.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return <div className="modal-scrim" role="presentation" onMouseDown={(event) => event.target === event.currentTarget && onClose()}><section className={`modal-card ${wide ? "modal-wide" : ""}`} role="dialog" aria-modal="true" aria-labelledby="modal-title"><header className="modal-header"><div><h2 id="modal-title">{title}</h2>{subtitle && <p>{subtitle}</p>}</div><button className="icon-button" onClick={onClose} aria-label="Close dialog"><Icon>close</Icon></button></header>{children}</section></div>;
}

function EventDetailsModal({ event, organizerEmail, registered, busy, onClose, onRegister, onCancel }) {
  const closed = statusIsClosed(event);
  const full = event.seats_remaining != null && event.seats_remaining <= 0;
  return <ModalFrame title={event.title} subtitle="Campus event details" onClose={onClose}>
    <div className="detail-art"><div className="art-orbit orbit-one" /><div className="art-orbit orbit-two" /><Icon>event</Icon></div>
    <div className="detail-content"><div className="detail-grid"><div><span className="field-label">Registration status</span><strong>{closed ? "Closed" : full ? "Full" : "Open"}</strong></div><div><span className="field-label">Organizer</span><strong className="id-text">{organizerEmail || event.organizer_id}</strong></div><div><span className="field-label">Registered students</span><strong>{event.registration_count ?? 0}</strong></div><div><span className="field-label">Available seats</span><strong>{event.seats_remaining ?? "Not limited"}</strong></div></div><p className="schema-note">This event record contains a title, status, and seat capacity. Schedule and venue details are not in the current database schema.</p></div>
    <footer className="modal-footer"><button className="button secondary" onClick={onClose}>Close</button>{registered ? <button className="button outline-danger" disabled={busy} onClick={onCancel}>{busy ? "Working…" : "Cancel registration"}</button> : <button className="button primary" disabled={busy || closed || full} onClick={onRegister}><Icon>how_to_reg</Icon>{busy ? "Working…" : closed ? "Registration closed" : full ? "Event full" : "Register now"}</button>}</footer>
  </ModalFrame>;
}

function EventFormModal({ event, busy, error, onClose, onSave }) {
  const [title, setTitle] = useState(event?.title || "");
  const [capacity, setCapacity] = useState(event?.capacity ?? "");
  const [localError, setLocalError] = useState("");
  const submit = (formEvent) => {
    formEvent.preventDefault();
    const cleanTitle = title.trim();
    if (!cleanTitle) return setLocalError("Enter an event title.");
    const amount = capacity === "" ? null : Number(capacity);
    if (amount !== null && (!Number.isInteger(amount) || amount > 2147483647 || amount < Number(event?.registration_count || 0) || amount < 1)) return setLocalError(`Capacity must be at least ${event?.registration_count || 0} current registrations, or left blank for no limit.`);
    setLocalError("");
    onSave({ title: cleanTitle, capacity: amount });
  };
  return <ModalFrame title={event ? "Edit event" : "Create event"} subtitle="Event details are saved to your campus database." onClose={onClose}>
    <form className="event-form" onSubmit={submit}>
      <label className="form-field"><span>Event title</span><input autoFocus maxLength="180" value={title} onChange={(eventChange) => setTitle(eventChange.target.value)} placeholder="e.g. Student research showcase" required /></label>
      <label className="form-field"><span>Seat capacity</span><input type="number" min={event?.registration_count || 1} max="2147483647" step="1" value={capacity} onChange={(eventChange) => setCapacity(eventChange.target.value)} /><small>Current registrations: {event?.registration_count || 0}. Leave blank for no seat limit.</small></label>
      {(localError || error) && <p className="form-error" role="alert">{localError || error}</p>}
      <div className="form-actions"><button type="button" className="button secondary" onClick={onClose}>Cancel</button><button type="submit" className="button primary" disabled={busy}><Icon>{event ? "save" : "publish"}</Icon>{busy ? "Saving…" : event ? "Save changes" : "Publish event"}</button></div>
    </form>
  </ModalFrame>;
}

function AttendeesModal({ event, rows, query, setQuery, loading, onClose }) {
  const filtered = rows.filter((row) => {
    const email = row.users?.email || "";
    return !query.trim() || email.toLowerCase().includes(query.trim().toLowerCase());
  });
  return <ModalFrame title="Registered students" subtitle={`${event.title} · ${rows.length} applicants`} onClose={onClose} wide>
    <div className="attendee-tools"><label className="search-box"><Icon>search</Icon><input value={query} onChange={(change) => setQuery(change.target.value)} placeholder="Search by student email…" aria-label="Search registered students" /></label><span className="count-pill large">{rows.length} registered</span></div>
    {loading ? <div className="modal-loading"><span className="spinner" />Loading registrations…</div> : <div className="table-scroll"><table className="attendee-table"><thead><tr><th>Student</th><th>Role</th><th>Registered at</th></tr></thead><tbody>{filtered.map((row) => <tr key={row.id}><td><span className="student-avatar"><Icon>person</Icon></span>{row.users?.email || row.user_id}</td><td>{row.users?.role || "Student"}</td><td>{formatStamp(row.created_at) || "—"}</td></tr>)}{filtered.length === 0 && <tr><td colSpan="3" className="table-empty">{rows.length ? "No students match this search." : "No registrations yet."}</td></tr>}</tbody></table></div>}
    <footer className="modal-footer"><span className="applicant-count"><Icon>groups</Icon>{rows.length} applicants</span><button className="button secondary" onClick={onClose}>Done</button></footer>
  </ModalFrame>;
}

export default App;
